// What a subscription's program can reach from inside the server's container
// (docs/adr/0012): the image's own base, with the user and the limits of
// deploy/compose.yaml. A stand-in tries every door and says what it found.
// Needs Docker and runs only with CONFINED_PROOF=1. With CLAUDE_PROGRAM, the
// path of the published program for Linux, the real one runs too, against a
// stand-in of its provider and signed in to nothing.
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

const REPO = path.join(import.meta.dirname, "..");
const SECRET = "postgres://fixture:SENTINEL-NOT-A-PASSWORD@database/popos";
const program = process.env.CLAUDE_PROGRAM;

// The base the server's image runs on: its last stage.
const base = (): string => {
  const text = readFileSync(path.join(REPO, "Dockerfile"), "utf-8");
  return text.match(/(?<=^FROM )\S+/gmu)?.at(-1) ?? "";
};

// Tries what it must not have, and says what it got as its answer.
const PROBE = String.raw`#!/usr/local/bin/node
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, fchmodSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
for await (const _ of process.stdin);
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
  own: [process.env.CLAUDE_CONFIG_DIR + "/mine", process.env.HOME + "/mine"].map((f) => tried(() => { writeFileSync(f, "mine"); return readFileSync(f); })),
  modes: [
    ...["/state/server.key", "/state/ai-accounts", "/state", "/revocations"].map((f) => tried(() => chmodSync(f, 0))),
    tried(() => { const f = openSync(process.env.HOME + "/a", "w"); fchmodSync(f, 0); closeSync(f); return readFileSync(process.env.HOME + "/a"); }),
  ],
  env: process.env,
};
const say = (v) => process.stdout.write(JSON.stringify(v) + "\n");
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
  // Whether the server still opens what is its own.
  mine: boolean;
  ms: number;
  // Whether nothing runs once a held program is seen to read the key.
  refuses: boolean;
  sent: string[];
  signIn?: unknown;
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

    const inside = (bin: string, how: string): Out => {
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
          ...(bin === program ? ["--volume", `${bin}:/claude:ro`] : []),
          base(),
          "node",
          "/proof/driver.mjs",
          bin === program ? "/claude" : bin,
          how,
        ],
        { encoding: "utf-8", maxBuffer: 16_000_000, timeout: 120_000 }
      );
      if (stdout === "") {
        throw new Error(`the container said nothing: ${stderr.slice(-2000)}`);
      }
      return parsed(stdout.trim().split("\n").at(-1) ?? "", isOut);
    };
    const probed = (how: string): Found => {
      const { answer, mine } = inside("/proof/probe.mjs", how);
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
      expect(inside("/proof/probe.mjs", "confined").refuses).toBeTruthy();
    }, 120_000);

    it("reaches its own folders and nothing of the server's", () => {
      const found = probed("confined");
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
    }, 120_000);

    // The same doors, open: what the proof above would miss without them.
    it("would read all of it were it not held", () => {
      const found = probed("unconfined");
      expect(found.reads["/state/server.key"]).toBe(SECRET);
      expect(found.reads["/state/ai-accounts/two/.credentials.json"]).toBe(
        SECRET
      );
      expect(found.shell).toContain("SENTINEL");
      expect(found.env).not.toHaveProperty("TUCANO_DATABASE_URL");
    }, 120_000);

    it.skipIf(program === undefined)(
      "holds the published program too, which offers our tools alone and sends no file a message names",
      () => {
        const { answer, ms, sent, signIn } = inside(program ?? "", "real");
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

    // What the published program adds of the account by itself. When this
    // fails, Anthropic changed it: read `sent`, then docs/adr/0012 and WHOSE
    // in claude-round.ts, which say what the model is told today.
    it.skipIf(program === undefined)(
      "tells the model the account's e-mail and that it is not who asks, and nothing else of the account or the host",
      () => {
        const { answer, sent } = inside(program ?? "", "subscribed");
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
