// A stand-in for Claude Code: a program that takes its flags, its environment
// and its input as the real one does, reads its tools from the server's list,
// and prints the lines the real one printed (test/fixtures/claude-stream.jsonl).
// What it answers comes from `brain`, in the test's own process. No account is
// ever signed in to and nothing leaves the machine.
import { chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import path from "node:path";

import { isRecord } from "../../src/core/ai/service";
import { claudeProgram } from "../../src/core/engines/claude-program";
import { codexProgram } from "../../src/core/engines/codex-program";
import type { Confine } from "../../src/core/engines/confined";
import { grokProgram } from "../../src/core/engines/grok-program";
import { PlanAccounts } from "../../src/core/engines/plan-accounts";
import type { PlanAccountsOptions } from "../../src/core/engines/plan-accounts";

export interface FakeCall {
  args: string[];
  env: Record<string, string>;
  // The signed-in code of the account's folder.
  account: string;
  input: { type: string; text?: string; source?: unknown }[];
  tools: { name: string }[];
  // What the model is told, and who may read the file it came in.
  system: { mode: number; text: string };
}

export interface FakeAnswer {
  text?: string;
  calls?: { name: string; arguments: unknown }[];
  stop?: string;
  // Writes this much, then `answer` gives the rest.
  goesOn?: boolean;
  error?: string;
  // Of a limit, in seconds.
  resetsAt?: number;
  usage?: { five_hour: { utilization: number; resetsAt: number } };
  // What it says it was started with, when not what it was given.
  offered?: string[];
  // Begins to answer, is refused its sign-in when it asks for the rest, and
  // asks again: `answer` gives the next one.
  again?: boolean;
  // Renews its sign-in before it goes on.
  renews?: boolean;
  // Begins to answer, starts a process of its own and says no more.
  hang?: boolean;
  // Takes this many megabytes first.
  takes?: number;
  // Leaves a process behind in a session of its own, holding its output open.
  // With "hang" or "drips", one that has none of its environment either.
  leaves?: boolean;
  // With "leaves", that one goes on writing, a little at a time, even once
  // nobody reads it.
  drips?: boolean;
  // With "leaves", that one is a program nobody may read.
  sealed?: boolean;
  // Leaves with no answer.
  quits?: boolean;
  // Its sign-in is over for good: it takes it out of the folder.
  over?: boolean;
  // Says this many megabytes in one line that never ends.
  floods?: number;
}

export const PAGE = "https://claude.ai/oauth/authorize?code=true&state=fixture";
export const GOOD = "good-code-";
// Taken, and then nothing says so: the program is ended before it can, and
// leaves as the real one does.
export const LOST = `${GOOD}lost`;

const SCRIPT = String.raw`
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const file = process.env.CLAUDE_CONFIG_DIR + "/.credentials.json";
const stands = await (await fetch("BRAIN_URL/started", { method: "POST", body: JSON.stringify({
  args, env: process.env, found: readdirSync(process.env.CLAUDE_CONFIG_DIR).toSorted(),
}) })).json();
const say = (v) => process.stdout.write(JSON.stringify(v) + "\n");
let input = "";
if (args[0] === "auth") {
  if (args[1] === "status") {
    if (stands === "hangs") await new Promise(() => setInterval(() => {}, 1000));
    process.stdout.write(typeof stands === "string" ? stands : JSON.stringify(stands ?? (existsSync(file)
      ? { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: "ana@example.com" }
      : { loggedIn: false, authMethod: "none" }), null, 2) + "\n");
    process.exit(0);
  }
  if (args[1] === "logout") { rmSync(file, { force: true }); process.exit(0); }
  process.stdout.write("Opening browser to sign in…\nIf the browser didn't open, visit:\nPAGE_URL\nPaste code here if prompted > ");
  for await (const piece of process.stdin) { input += piece; if (input.includes("\n")) break; }
  if (!input.startsWith("GOOD_CODE")) {
    process.stderr.write("Couldn't log in: That code wasn't accepted.\n");
    process.exit(1);
  }
  writeFileSync(file, input.trim(), { mode: 0o600 });
  if (input.trim() === "LOST_CODE") process.exit(143);
  process.stdout.write("Login successful.\n");
  process.exit(0);
}
for await (const piece of process.stdin) input += piece;
const url = process.env.TUCANO_MCP_URL;
const rpc = async (method, params) => {
  const res = await fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return await res.json();
};
const missing = (await rpc("server/discover", {})).error?.code;
if (missing !== -32601) throw new Error("an unknown method was not refused");
const { result: { tools } } = await rpc("tools/list", {});
const told = args[args.indexOf("--system-prompt-file") + 1];
const system = { mode: statSync(told).mode % 0o1000, text: readFileSync(told, "utf-8") };
const ask = async () => await (await fetch("BRAIN_URL", { method: "POST", body: JSON.stringify({
  account: existsSync(file) ? readFileSync(file, "utf-8") : "",
  args, env: process.env, input: JSON.parse(input).message.content, system, tools,
}) })).json();
const begins = () => say({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 5 } } } });
let answer = await ask();
say({ type: "system", subtype: "init", tools: answer.offered ?? tools.map((t) => "mcp__popos__" + t.name) });
while (answer.again) {
  begins();
  say({ type: "system", subtype: "api_retry", attempt: 0, max_retries: 0, error_status: 401, error: "authentication_failed" });
  answer = await ask();
}
if (answer.renews) writeFileSync(file, readFileSync(file, "utf-8") + " renewed");
if (answer.leaves) {
  const sealed = process.env.CLAUDE_CONFIG_DIR + "/sealed";
  if (answer.sealed) {
    // Not /bin/sleep: in some systems one program answers by many names.
    copyFileSync("/bin/sh", sealed);
    chmodSync(sealed, 0o111);
  }
  const [run, ...its] = answer.sealed ? [sealed, "-c", "while :; do /bin/sleep 1; done"] : answer.drips
    ? ["/bin/sh", "-c", "trap '' PIPE; while :; do echo drip; sleep 0.1; done"]
    : ["/bin/sleep", "300"];
  const child = spawn(run, its, { detached: true, env: answer.hang || answer.drips ? {} : process.env, stdio: ["ignore", "inherit", "inherit"] });
  child.unref();
  writeFileSync(process.env.CLAUDE_CONFIG_DIR + "/stray.pid", String(child.pid));
}
if (answer.quits) process.exit(1);
for (let mb = 0; mb < (answer.floods ?? 0); mb += 1) {
  const piece = "x".repeat(1024 * 1024);
  if (!process.stdout.write(piece)) await new Promise((r) => process.stdout.once("drain", r));
}
if (answer.floods) setInterval(() => taken.at(0), 1000);
const taken = Buffer.alloc((answer.takes ?? 0) * 1024 * 1024, 1);
if (answer.hang) {
  begins();
  try {
    const child = spawn("sleep", ["300"], { stdio: "ignore" });
    writeFileSync(process.env.CLAUDE_CONFIG_DIR + "/child.pid", String(child.pid));
  } catch {
    // A held one starts nothing, and says no more all the same.
  }
  setInterval(() => taken.at(0), 1000);
} else if (answer.floods) {
  // Until it is ended.
} else if (answer.error) {
  if (answer.over) rmSync(file, { force: true });
  if (answer.resetsAt) say({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: answer.resetsAt } });
  say({ type: "assistant", error: answer.error, message: { content: [{ type: "text", text: "raw words of the program" }] } });
  say({ type: "result", subtype: "success", is_error: true, result: "raw words of the program" });
  process.exit(1);
} else {
  const event = (event) => say({ type: "stream_event", event });
  begins();
  let index = 0;
  let writing = false;
  const write = (text) => {
    if (!writing) event({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
    writing = true;
    event({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
  };
  while (answer.goesOn) {
    write(answer.text);
    answer = await ask();
  }
  if (answer.text) write(answer.text);
  if (writing) index += 1;
  for (const call of answer.calls ?? []) {
    event({ type: "content_block_start", index, content_block: { type: "tool_use", id: "toolu_" + process.pid + "_" + index, name: "mcp__popos__" + call.name } });
    event({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.arguments) } });
    index += 1;
  }
  event({ type: "message_delta", delta: { stop_reason: answer.stop ?? (answer.calls ? "tool_use" : "end_turn") }, usage: { output_tokens: 7 } });
  event({ type: "message_stop" });
  if (answer.usage) say({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: answer.usage } });
  if (answer.calls) {
    await rpc("tools/call", { name: answer.calls[0].name, arguments: answer.calls[0].arguments });
    throw new Error("the server answered a tool's call");
  }
  say({ type: "result", subtype: "success", is_error: false, result: answer.text });
}
`;

// Each time it was started, and what it found in the account's folder.
export type FakeStart = Pick<FakeCall, "args" | "env"> & { found: string[] };

export interface FakeClaude {
  bin: string;
  // Every call so far, oldest first.
  calls: FakeCall[];
  // Every time it was started, for a call or for the account.
  starts: FakeStart[];
  close: () => void;
}

// What it says of the account, in place of what its folder has: an answer, words
// that are none, or nothing at all.
export type FakeStanding = Record<string, unknown> | string;
export const HANGS = "hangs";
export const signedInTo = (plan: unknown): Record<string, unknown> => ({
  authMethod: "claude.ai",
  loggedIn: true,
  subscriptionType: plan,
});

const isStart = (v: unknown): v is FakeStart =>
  isRecord(v) && Array.isArray(v.args) && Array.isArray(v.found);
const isCall = (v: unknown): v is FakeCall =>
  isRecord(v) && Array.isArray(v.input) && Array.isArray(v.tools);

export async function listen(server: Server): Promise<string> {
  // oxlint-disable-next-line promise/avoid-new -- it says it listens with an event
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("it has no address");
  }
  return `http://127.0.0.1:${address.port}`;
}

// Writes the program in `dir`. `answer` is asked for each call, and `standing`
// each time it is started.
export async function fakeClaude(
  dir: string,
  answer: (call: FakeCall, n: number) => FakeAnswer | Promise<FakeAnswer>,
  standing?: () => FakeStanding | undefined
): Promise<FakeClaude> {
  const calls: FakeCall[] = [];
  const starts: FakeStart[] = [];
  const server = createServer((req, res) => {
    const reply = async (): Promise<void> => {
      let body = "";
      for await (const piece of req) {
        body += String(piece);
      }
      const call: unknown = JSON.parse(body);
      if (req.url === "/started" && isStart(call)) {
        starts.push(call);
        res.end(JSON.stringify(standing?.() ?? null));
        return;
      }
      if (!isCall(call)) {
        throw new Error("not a call of the stand-in");
      }
      calls.push(call);
      res.end(JSON.stringify(await answer(call, calls.length)));
    };
    void reply();
  });
  const url = await listen(server);
  const bin = path.join(dir, "claude.mjs");
  writeFileSync(
    bin,
    `#!${process.execPath}\n${SCRIPT.replace("PAGE_URL", PAGE)
      .replace("LOST_CODE", LOST)
      .replace("GOOD_CODE", GOOD)
      .replaceAll("BRAIN_URL", url)}`
  );
  chmodSync(bin, 0o755);
  return {
    bin,
    calls,
    starts,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

// No confinement: what the real one holds is proved where the kernel can hold
// it (test/plan-confined-docker.test.ts).
export const unconfined: Confine = async ({ bin }, args) =>
  await Promise.resolve({ args: [...args], file: bin });

type At = () => Promise<string> | string;
const at = (of?: At) => async (): Promise<string> =>
  await (of === undefined
    ? Promise.reject(new Error("no program"))
    : Promise.resolve(of()));

// The programs a test has a stand-in of, by its path.
export const programs = (
  bins: { claude?: At; codex?: At; grok?: At } = {}
): PlanAccountsOptions["programs"] => ({
  anthropic: claudeProgram(at(bins.claude)),
  openai: codexProgram(at(bins.codex)),
  xai: grokProgram(at(bins.grok)),
});

// Where a test has no subscription: none can run.
export const noPrograms = (): PlanAccounts =>
  new PlanAccounts({
    confine: async () => await Promise.resolve(null),
    dir: "/nonexistent",
    memoryMb: 1,
    processes: 1,
    programs: programs(),
  });
