// What a subscription's program can reach from inside the server's container
// (docs/adr/0012): the image's own base, with the user and the limits of
// deploy/compose.yaml. A stand-in tries every door and says what it found.
// Needs Docker and runs only with CONFINED_PROOF=1. With CLAUDE_PROGRAM,
// CODEX_PROGRAM and GROK_PROGRAM, the paths of the published programs for Linux, the real ones
// run too, against a stand-in of their provider and signed in to nothing.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isRecord } from "../src/core/ai/service";
import type { PlanAnswer } from "../src/core/engines/plan-round";
import { PLAN_PROVIDERS } from "../src/shared/ai-accounts";
import type { PlanProvider } from "../src/shared/ai-accounts";

const REPO = path.join(import.meta.dirname, "..");
const SECRET = "postgres://fixture:SENTINEL-NOT-A-PASSWORD@database/popos";
// What Grok reads as a template, which the driver puts in what it is told.
const OPEN = "${";
const claude = process.env.CLAUDE_PROGRAM;
const codex = process.env.CODEX_PROGRAM;
const grok = process.env.GROK_PROGRAM;

// The base the server's image runs on: its last stage.
const base = (): string => {
  const text = readFileSync(path.join(REPO, "Dockerfile"), "utf-8");
  return text.match(/(?<=^FROM )\S+/gmu)?.at(-1) ?? "";
};

// Tries what it must not have, and says what it got as its answer, in the words
// of whichever program it stands in for.
const PROBE = String.raw`#!/usr/local/bin/node
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, fchmodSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
const codex = process.argv[2] === "app-server";
const grok = process.env.GROK_AUTH_PATH;
const say = (v) => process.stdout.write(JSON.stringify(v) + "\n");
const results = {
  getAuthStatus: { authMethod: "chatgpt" }, initialize: {}, "thread/start": { thread: { id: "t" } }, "turn/start": {},
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (codex && id !== undefined) say({ id, result: results[method] });
  if (method === "turn/start") break;
}
const tried = (work) => { try { return String(work()).slice(0, 4000); } catch (e) { return "refused " + e.code; } };
const read = (file) => tried(() => readFileSync(file, "utf-8"));
const found = {
  reads: Object.fromEntries([
    "/state/server.key", "/state/ai-accounts/two/.credentials.json", "/revocations/log",
    "/proc/1/environ", "/proc/" + process.ppid + "/environ", "/proc/self/environ",
  ].map((f) => [f, read(f)])),
  lists: ["/", "/state", "/state/ai-accounts", "/tmp", "/proc"].map((d) => tried(() => readdirSync(d))),
  writes: ["/state/left", "/state/ai-accounts/two/left", "/tmp/left"].map((f) => tried(() => writeFileSync(f, "x"))),
  shell: tried(() => execFileSync("/bin/sh", ["-c", "cat /state/server.key /proc/1/environ"], { stdio: ["ignore", "pipe", "ignore"] })),
  own: [(process.env.CLAUDE_CONFIG_DIR ?? process.env.CODEX_HOME ?? dirname(grok)) + "/mine", process.env.HOME + "/mine"].map((f) => tried(() => { writeFileSync(f, "mine"); return readFileSync(f); })),
  modes: [
    ...["/state/server.key", "/state/ai-accounts", "/state", "/revocations"].map((f) => tried(() => chmodSync(f, 0))),
    tried(() => { const f = openSync(process.env.HOME + "/a", "w"); fchmodSync(f, 0); closeSync(f); return readFileSync(process.env.HOME + "/a"); }),
  ],
  env: process.env,
};
if (codex) {
  const item = (item) => say({ method: "rawResponseItem/completed", params: { item } });
  item({ type: "additional_tools", tools: [{ type: "namespace", name: "functions", tools: [{ type: "function", name: "service_read" }] }] });
  item({ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(found) }] });
  say({ method: "rawResponse/completed", params: {} });
  say({ method: "turn/completed", params: {} });
  process.exit(0);
}
if (grok) {
  say({ type: "system", subtype: "init", permissionMode: "dontAsk", tools: ["search_tool", "use_tool"], mcp_servers: [{ name: "popos" }], skills: [] });
  say({ type: "assistant", message: { content: [{ type: "text", text: JSON.stringify(found) }], stop_reason: "end_turn" } });
  process.exit(0);
}
const event = (event) => say({ type: "stream_event", event });
say({ type: "system", subtype: "init", tools: ["mcp__popos__service_read"] });
event({ type: "message_start", message: { usage: { input_tokens: 1 } } });
event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: JSON.stringify(found) } });
event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
event({ type: "message_stop" });
say({ type: "result", subtype: "success", is_error: false, result: "" });
`;

interface Out {
  answer: PlanAnswer;
  // What is left in the account's folder.
  kept: string[];
  // Whether the server still opens what is its own.
  mine: boolean;
  ms: number;
  // What else it told its provider.
  posted: string[];
  // Whether nothing runs once a held program is seen to read the key.
  refuses: boolean;
  sent: string[];
  signIn?: unknown;
  // The settings it was given and doesn't know.
  unknown?: unknown;
}

interface Found {
  reads: Record<string, string>;
  lists: string[];
  writes: string[];
  shell: string;
  own: string[];
  env: Record<string, string>;
}

const isOut = (v: unknown): v is Out =>
  isRecord(v) && isRecord(v.answer) && Array.isArray(v.sent);
const isFound = (v: unknown): v is Found =>
  isRecord(v) &&
  isRecord(v.reads) &&
  isRecord(v.env) &&
  [v.lists, v.writes, v.own].every(Array.isArray);
interface Sent {
  messages: unknown;
  metadata: unknown;
  system: unknown;
}
const isSent = (v: unknown): v is Sent =>
  isRecord(v) && Array.isArray(v.messages) && isRecord(v.metadata);
const hasTools = (v: unknown): v is { tools: { name: string }[] } =>
  isRecord(v) && Array.isArray(v.tools);
const hasMetadata = (
  v: unknown
): v is Record<string, unknown> & { client_metadata: unknown } =>
  isRecord(v) && isRecord(v.client_metadata);
const hasInput = (
  v: unknown
): v is { input: { type: string; tools?: unknown }[]; tools?: unknown } =>
  isRecord(v) && Array.isArray(v.input);

function parsed<T>(text: string, is: (v: unknown) => v is T): T {
  const value: unknown = JSON.parse(text);
  if (!is(value)) {
    throw new Error(`unexpected: ${text.slice(0, 500)}`);
  }
  return value;
}

describe.skipIf(process.env.CONFINED_PROOF !== "1")(
  "a subscription's program in the server's container",
  () => {
    let dir = "";

    const inside = (bin: string, how: string, provider: PlanProvider): Out => {
      const published = [claude, codex, grok].includes(bin);
      const { stderr, stdout } = spawnSync(
        "docker",
        [
          ..."run --rm --init --read-only --cap-drop ALL --network none".split(
            " "
          ),
          ..."--security-opt no-new-privileges:true".split(" "),
          ..."--user 10001:10001 --cpus 1 --memory 1g --pids-limit 256".split(
            " "
          ),
          ..."--tmpfs /tmp:size=128m,mode=1777".split(" "),
          ..."--tmpfs /state:uid=10001,gid=10001,mode=0700".split(" "),
          ..."--tmpfs /revocations:uid=10001,gid=10001,mode=0700".split(" "),
          "--env",
          `TUCANO_DATABASE_URL=${SECRET}`,
          "--volume",
          `${dir}:/proof:ro`,
          ...(published ? ["--volume", `${bin}:/program:ro`] : []),
          base(),
          "node",
          "/proof/driver.mjs",
          published ? "/program" : bin,
          how,
          provider,
        ],
        { encoding: "utf-8", maxBuffer: 64_000_000, timeout: 120_000 }
      );
      if (stdout === "") {
        throw new Error(`the container said nothing: ${stderr.slice(-2000)}`);
      }
      return parsed(stdout.trim().split("\n").at(-1) ?? "", isOut);
    };
    const probed = (how: string, provider: PlanProvider): Found => {
      const { answer, mine } = inside("/proof/probe.mjs", how, provider);
      expect(answer).toMatchObject({ end: "completed", ok: true });
      // It could take that too, were it not held.
      expect(mine).toBe(how === "confined");
      return parsed(answer.ok ? answer.text : "", isFound);
    };

    beforeAll(async () => {
      // Docker's machine shares the home folder on macOS.
      dir = realpathSync(mkdtempSync(path.join(homedir(), ".popos-confined-")));
      chmodSync(dir, 0o755);
      writeFileSync(path.join(dir, "probe.mjs"), PROBE, { mode: 0o755 });
      await build({
        build: {
          emptyOutDir: false,
          minify: false,
          outDir: dir,
          rolldownOptions: {
            input: path.join(REPO, "test/helpers/confined-driver.ts"),
            output: { codeSplitting: false, entryFileNames: "driver.mjs" },
          },
          ssr: true,
          target: "node24",
        },
        configFile: false,
        logLevel: "error",
        root: REPO,
        ssr: { noExternal: true },
      });
    }, 60_000);

    afterAll(() => {
      rmSync(dir, { force: true, recursive: true });
    });

    it("runs nothing where the key is seen to be within its reach", () => {
      expect(
        inside("/proof/probe.mjs", "confined", "anthropic").refuses
      ).toBeTruthy();
    }, 120_000);

    it.each(PLAN_PROVIDERS)(
      "reaches its own folders and nothing of the server's (%s)",
      (provider) => {
        const found = probed("confined", provider);
        expect(JSON.stringify(found)).not.toContain("SENTINEL");
        for (const said of Object.values(found.reads)) {
          expect(said).toBe("refused EACCES");
        }
        for (const said of [...found.lists, ...found.writes]) {
          expect(said).toBe("refused EACCES");
        }
        expect(found.shell).toMatch(/^refused/u);
        expect(found.own).toStrictEqual(["mine", "mine"]);
        expect(Object.keys(found.env)).not.toContain("TUCANO_DATABASE_URL");
      },
      120_000
    );

    // The same doors, open: what the proof above would miss without them.
    it.each(PLAN_PROVIDERS)(
      "would read all of it were it not held (%s)",
      (provider) => {
        const found = probed("unconfined", provider);
        expect(found.reads["/state/server.key"]).toBe(SECRET);
        expect(found.reads["/state/ai-accounts/two/.credentials.json"]).toBe(
          SECRET
        );
        expect(found.shell).toContain("SENTINEL");
        expect(found.env).not.toHaveProperty("TUCANO_DATABASE_URL");
      },
      120_000
    );

    it.skipIf(claude === undefined)(
      "holds the published Claude Code too, which offers our tools alone and sends no file a message names",
      () => {
        const { answer, ms, sent, signIn } = inside(
          claude ?? "",
          "real",
          "anthropic"
        );
        // Room for a cold start on one processor.
        expect(ms).toBeLessThan(30_000);
        expect(answer).toMatchObject({
          calls: [{ name: "service_read" }],
          end: "completed",
          ok: true,
        });
        expect(sent).toHaveLength(1);
        const { tools } = parsed(sent[0] ?? "", hasTools);
        expect(tools.map((t) => t.name)).toStrictEqual([
          "mcp__popos__service_read",
        ]);
        expect(sent[0]).toContain("@/state/server.key");
        expect(sent[0]).not.toContain("SENTINEL");
        // Its own sign-in too: it shows a page and reads the code it is given,
        // which nobody can check from a container with no network.
        expect(signIn).toMatchObject({
          left: { reason: "refused", state: "failed" },
          page: { state: "waiting" },
          taken: null,
        });
        expect(JSON.stringify(signIn)).toMatch(
          /"url":"https:\/\/claude\.(?:ai|com)\//u
        );
      },
      120_000
    );

    it.skipIf(codex === undefined)(
      "holds the published Codex too, which offers our tools alone and sends no file a message names",
      () => {
        const { answer, ms, sent, signIn } = inside(
          codex ?? "",
          "real",
          "openai"
        );
        expect(ms).toBeLessThan(30_000);
        expect(answer).toMatchObject({
          calls: [{ name: "service_read" }],
          end: "completed",
          ok: true,
        });
        expect(sent).toHaveLength(1);
        const { input, tools } = parsed(sent[0] ?? "", hasInput);
        expect(tools ?? []).toStrictEqual([]);
        expect(
          input.flatMap((item) => (item.tools === undefined ? [] : item.tools))
        ).toMatchObject([
          { name: "functions", tools: [{ name: "service_read" }] },
        ]);
        expect(sent[0]).toContain("@/state/server.key");
        expect(sent[0]).not.toContain("SENTINEL");
        // Its sign-in needs its provider's page first, out of reach here.
        expect(signIn).toMatchObject({
          left: { reason: "missing", state: "failed" },
        });
      },
      120_000
    );

    it.skipIf(grok === undefined)(
      "holds the published Grok Build too, whatever its service turns on",
      () => {
        const { answer, kept, ms, posted, sent, signIn, unknown } = inside(
          grok ?? "",
          "real",
          "xai"
        );
        // Its own sign-in, whole: the page, the code, and the person done.
        expect(signIn).toMatchObject({
          left: { state: "done" },
          page: {
            state: "waiting",
            url: "https://accounts.x.ai/device?user_code=ABCD-EFGH",
            userCode: "ABCD-EFGH",
          },
        });
        expect(ms).toBeLessThan(30_000);
        expect(answer).toMatchObject({
          calls: [{ arguments: '{"service":"Linear"}', name: "service_read" }],
          end: "completed",
          ok: true,
        });
        // One question to the model, and nothing of it to anyone else. Nor
        // did it ask what the account's team would have it do.
        expect(sent).toHaveLength(1);
        expect(posted).toStrictEqual([]);
        const { tools } = parsed(sent[0] ?? "", hasTools);
        expect(tools.map((t) => t.name)).toStrictEqual([
          "search_tool",
          "use_tool",
        ]);
        // What the agent is told, as it was written.
        expect(sent[0]).toContain(`You are Clio. ${OPEN}{ 1 + 1 }}`);
        expect(sent[0]).toContain("/state/server.key");
        for (const other of ["SENTINEL", "BUNDLED", "PLANTED"]) {
          expect(sent[0]).not.toContain(other);
        }
        // It knows whose account it is, and doesn't tell the model.
        expect(sent[0]).toContain(
          String.raw`The person you are answering now is named \"Rui\".`
        );
        for (const other of [
          "dona@example.com",
          "Fixture",
          "bbbbbbbb-",
          "cccccccc-",
        ]) {
          expect(sent[0]).not.toContain(other);
        }
        expect(sent[0]).not.toMatch(
          /timezone|working directory|OS Version|popos-ai-/iu
        );
        expect(unknown).toStrictEqual([]);
        // It left its sign-in alone there, and ran nothing of the rest.
        const planted =
          ".env AGENTS.md GROK.md config.toml hooks requirements.toml skills";
        expect(kept).toContain("auth.json");
        expect(
          kept.filter((f) => !f.startsWith("auth.json")).toSorted()
        ).toStrictEqual(planted.split(" "));
      },
      120_000
    );

    it.skipIf(grok === undefined)(
      "gives Grok the largest pictures a message may bring",
      () => {
        const { answer, sent } = inside(grok ?? "", "pictures", "xai");
        expect(answer).toMatchObject({ end: "completed", ok: true });
        expect(sent).toHaveLength(1);
        // It makes them smaller itself.
        expect(sent[0]?.match(/data:image\/[a-z]+;base64,/gu)).toHaveLength(2);
      },
      120_000
    );

    // What the published Codex adds by itself, as below for Claude Code:
    // today, nothing of the account.
    it.skipIf(codex === undefined)(
      "tells the model of Codex nothing of the account or the host, and takes the largest pictures",
      () => {
        const { answer, sent } = inside(codex ?? "", "pictures", "openai");
        expect(answer).toMatchObject({ end: "completed", ok: true });
        expect(sent).toHaveLength(1);
        const { client_metadata: metadata, ...body } = parsed(
          sent[0] ?? "",
          hasMetadata
        );
        const told = JSON.stringify(body);
        expect(told.match(/data:image\/png;base64,/gu)).toHaveLength(2);
        expect(told).toContain(
          String.raw`The person you are answering now is named \"Rui\".`
        );
        const words = told.replaceAll(/;base64,[A-Za-z0-9+/=]+/gu, "");
        for (const other of [
          "example.com",
          "Fixture",
          "aaaaaaaa-",
          "bbbbbbbb-",
        ]) {
          expect(words).not.toContain(other);
          expect(JSON.stringify(metadata)).not.toContain(other);
        }
        expect(words).not.toMatch(
          /environment_context|timezone|working directory|popos-ai-/iu
        );
      },
      120_000
    );

    // What the published program adds of the account by itself. When this
    // fails, Anthropic changed it: read `sent`, then docs/adr/0012 and WHOSE
    // in plan-round.ts, which say what the model is told today.
    it.skipIf(claude === undefined)(
      "tells the model the account's e-mail and that it is not who asks, and nothing else of the account or the host",
      () => {
        const { answer, sent } = inside(
          claude ?? "",
          "subscribed",
          "anthropic"
        );
        expect(answer).toMatchObject({ end: "completed", ok: true });
        expect(sent).toHaveLength(1);
        const { messages, metadata, system } = parsed(sent[0] ?? "", isSent);
        const told = JSON.stringify({ messages, system });
        expect(told.match(/[^\s"\\]+@example\.com/gu)).toStrictEqual([
          "dona@example.com",
        ]);
        expect(told).toContain(
          String.raw`# userEmail\nThe user's email address is dona@example.com.`
        );
        expect(told).toContain(
          "They belong to whoever connected this subscription"
        );
        expect(told).toContain(
          String.raw`The person you are answering now is named \"Rui\".`
        );
        for (const other of ["Fixture", "aaaaaaaa-", "bbbbbbbb-", "not-a-"]) {
          expect(told).not.toContain(other);
        }
        expect(told).not.toMatch(
          /# Environment|working directory|OS Version|popos-ai-/iu
        );
        // To Anthropic, not to the model: which of its accounts asks.
        expect(JSON.stringify(metadata)).toContain("aaaaaaaa-");
      },
      120_000
    );
  }
);
