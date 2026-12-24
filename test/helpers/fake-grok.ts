// A stand-in for Grok Build: a program that takes its flags and its files as
// the real one does (1.0.116) and prints the lines it printed. What it answers
// comes from `brain`, in the test's own process. No account is ever signed in
// to and nothing leaves the machine.
import { chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

import { isRecord } from "../../src/core/ai/service";
import { listen } from "./fake-claude";
import type { FakeSignIn } from "./fake-codex";

export interface FakeGrokCall {
  args: string[];
  env: Record<string, string>;
  // What the account's folder keeps of its sign-in.
  account: string;
  files: { agent: string; authorities: string; config: string };
  prompt: { type: string; text?: string; data?: string; mimeType?: string }[];
  // The server's own list, as the program reads it.
  tools: { name: string }[];
}

export interface FakeGrokAnswer {
  text?: string;
  // Writes this much, then `answer` gives the rest.
  goesOn?: boolean;
  // What the model asks of `use_tool`, or of the tool it names.
  asks?: { name?: string; input: unknown }[];
  // It reads how a tool is used first.
  searches?: boolean;
  stop?: string | null;
  // The words its last line has.
  error?: string;
  subtype?: string;
  // What it says it was started with, when not what it was given.
  init?: Record<string, unknown>;
  // It reads how a tool is used, and asks again.
  again?: boolean;
  // Its sign-in was refused, and it renewed it before the model answered.
  renews?: boolean;
  // Starts a process of its own and never ends the answer it began.
  hang?: boolean;
}

// How a sign-in ends when the person allowed it, or before they could.
export type FakeGrokLeaves = "cut" | "done" | "killed" | "no-code" | "no-file";
// What a look at the account does with its sign-in: nothing, or renews one near
// its end, can't just now, or learns that it is over.
export type FakeGrokLook = "down" | "over" | "renews" | "said";

export const GROK_PAGE = "https://accounts.x.ai/device?user_code=ABCD-EFGH";
export const GROK_CODE = "ABCD-EFGH";

const SCRIPT = String.raw`
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const file = process.env.GROK_AUTH_PATH;
const home = process.env.GROK_HOME;
const ask = async (what, body) => await (await fetch("BRAIN_URL/" + what, { method: "POST", body: JSON.stringify(body) })).json();
const say = (v) => process.stdout.write(JSON.stringify(v) + "\n");
const read = (f) => (existsSync(f) ? readFileSync(f, "utf-8") : "");
const after = (flag) => args[args.indexOf(flag) + 1];
const signedInAs = () => {
  try {
    return Object.values(JSON.parse(read(file)))[0]?.key ?? "";
  } catch {
    return "";
  }
};
const signIn = (key) => writeFileSync(file, JSON.stringify({ "https://auth.x.ai::fixture": { key, refresh_token: "fixture" } }), { mode: 0o600 });
const renew = () => signIn(signedInAs() + " renewed");
if (args[0] === "logout") {
  await ask("logout", signedInAs());
  rmSync(file, { force: true });
  process.exit(0);
}
if (args[0] === "models") {
  const how = signedInAs() ? await ask("look", {}) : "none";
  // It says how the sign-in was before it renewed it.
  const near = how === "renews" && !signedInAs().endsWith(" renewed");
  if (near) renew();
  if (how === "over") writeFileSync(file, "{}");
  const said = near || ["down", "none", "over"].includes(how) ? "You are not authenticated." : "You are logged in with grok.com.";
  process.stdout.write(said + "\n\nAvailable models:\n  * grok-4.6 (default)\n", () => process.exit(0));
  await new Promise(() => {});
}
if (args[0] === "login") {
  if (args[1] !== "--device-auth") process.exit(2);
  const how = await ask("leaves", {});
  if (how === "no-code") {
    process.stderr.write("Error: raw words of the program\n");
    process.exit(1);
  }
  process.stderr.write("To sign in, open this URL in your browser:\n\n  PAGE_URL\n\nConfirm this code in your browser:\n\n  ABCD-EFGH\n\nWaiting for authorization...\n");
  const name = await ask("login", {});
  if (name === null) {
    process.stderr.write("Error: raw words of the program\n");
    process.exit(1);
  }
  if (how === "no-file") process.exit(0);
  if (how === "cut") process.kill(process.pid, "SIGKILL");
  signIn(name);
  if (how === "killed") process.kill(process.pid, "SIGKILL");
  process.stderr.write("Signed in as ana@example.com\n");
  process.exit(0);
}
const ends = (more) => say({ type: "result", subtype: "error_during_execution", is_error: true, ...more });
const init = (more) => say({ type: "system", subtype: "init", permissionMode: after("--permission-mode"), skills: [], ...more });
if (!signedInAs()) {
  init({ permissionMode: "default", tools: [], mcp_servers: [] });
  ends({ errors: ["Not signed in. To authenticate without a browser, run:\n  grok login --device-code"] });
  process.exit(1);
}
const config = read(home + "/config.toml");
const url = /^\[mcp_servers\.popos\]\n(?:.*\n)*?url = "(.*)"$/mu.exec(config)?.[1];
let tools = [];
if (url !== undefined) {
  const res = await fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  tools = (await res.json()).result.tools;
}
const streamed = (type, more) => args.includes("--include-partial-messages") && say({ type: "stream_event", event: { type, ...more } });
const turn = async () => {
  const answer = await ask("turn", {
    account: signedInAs(), args, env: process.env, tools, prompt: JSON.parse(read(after("--prompt-file"))),
    files: { agent: read(after("--agent")), authorities: read(process.env.SSL_CERT_FILE), config },
  });
  if (answer.renews) renew();
  return answer;
};
let answer = await turn();
const removed = args.includes("--disallowed-tools") ? after("--disallowed-tools").split(",") : [];
init({
  tools: after("--tools").split(",").filter((t) => !removed.includes(t)),
  mcp_servers: url === undefined ? [] : [{ name: "popos", status: "pending" }],
  ...answer.init,
});
if (answer.hang) {
  streamed("message_start");
  const child = spawn("sleep", ["300"], { stdio: "ignore" });
  writeFileSync(file.replace("auth.json", "child.pid"), String(child.pid));
  // The real one says it was cancelled, and goes.
  process.once("SIGTERM", () => {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, stop_reason: "cancelled", errors: ["cancelled"] }) + "\n", () => process.exit(143));
  });
  setInterval(() => undefined, 1000);
  await new Promise(() => {});
}
const usage = { input_tokens: 10, output_tokens: 6, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
let written = "";
const message = (content, stop_reason) => {
  if (written === "") streamed("message_start");
  streamed("message_stop");
  say({ type: "assistant", message: { role: "assistant", content, stop_reason, usage } });
};
const use = (name, input, i) => ({ type: "tool_use", id: "call_" + process.pid + "_" + i, name, input });
while (answer.searches || answer.again) {
  message([{ type: "text", text: "Let me look." }, use("search_tool", { query: "service" }, "s")], "tool_use");
  say({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "how it is used" }] } });
  if (!answer.again) break;
  answer = await turn();
}
while (answer.goesOn) {
  if (written === "") streamed("message_start");
  streamed("content_block_delta", { index: 0, delta: { type: "text_delta", text: answer.text } });
  written += answer.text;
  answer = await turn();
}
if (written !== "") answer = { ...answer, text: written + answer.text };
const asks = (answer.asks ?? []).map((a, i) => use(a.name ?? "use_tool", a.input, i));
if (answer.error === undefined || answer.text !== undefined) {
  const text = answer.text === undefined ? [] : [{ type: "text", text: answer.text }];
  message([...text, ...asks], answer.stop === undefined ? (asks.length > 0 ? "tool_use" : "end_turn") : answer.stop);
}
if (answer.error !== undefined) ends({ subtype: answer.subtype ?? "error_during_execution", errors: [answer.error] });
else if (asks.length > 0) ends({ errors: ["cancelled"] });
else say({ type: "result", subtype: "success", is_error: false, result: answer.text });
`;

export interface FakeGrok {
  bin: string;
  // Every call so far, oldest first.
  calls: FakeGrokCall[];
  // The sign-ins it forgot.
  signedOut: string[];
  close: () => void;
}

// Whom the file it keeps a sign-in in is of, or the whole of any other.
export const keptIn = (text: string): string =>
  /"key":"(?<name>[^"]*)"/u.exec(text)?.groups?.name ?? text;

const isCall = (v: unknown): v is FakeGrokCall =>
  isRecord(v) && Array.isArray(v.prompt) && isRecord(v.files);

// Writes the program in `dir`. `o.answer` is asked for each call.
export async function fakeGrok(
  dir: string,
  o: {
    answer: (
      call: FakeGrokCall,
      n: number
    ) => FakeGrokAnswer | Promise<FakeGrokAnswer>;
    leaves?: () => FakeGrokLeaves;
    look?: () => FakeGrokLook | Promise<FakeGrokLook>;
    signIn: FakeSignIn;
    page?: string;
  }
): Promise<FakeGrok> {
  const calls: FakeGrokCall[] = [];
  let signIns = 0;
  const fake: FakeGrok = {
    bin: path.join(dir, "grok.mjs"),
    calls,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
    signedOut: [],
  };
  const reply = async (what: string, asked: unknown): Promise<unknown> => {
    switch (what) {
      case "/login": {
        signIns += 1;
        return await o.signIn(signIns);
      }
      case "/leaves": {
        return o.leaves?.() ?? "done";
      }
      case "/look": {
        return (await o.look?.()) ?? "said";
      }
      case "/logout": {
        fake.signedOut.push(String(asked));
        return null;
      }
      default: {
        if (!isCall(asked)) {
          throw new Error("not a call of the stand-in");
        }
        calls.push(asked);
        return await o.answer(asked, calls.length);
      }
    }
  };
  const server = createServer((req, res) => {
    const respond = async (): Promise<void> => {
      let body = "";
      for await (const piece of req) {
        body += String(piece);
      }
      res.end(JSON.stringify(await reply(req.url ?? "", JSON.parse(body))));
    };
    void respond();
  });
  const url = await listen(server);
  writeFileSync(
    fake.bin,
    `#!${process.execPath}\n${SCRIPT.replaceAll("BRAIN_URL", url).replace(
      "PAGE_URL",
      o.page ?? GROK_PAGE
    )}`
  );
  chmodSync(fake.bin, 0o755);
  return fake;
}
