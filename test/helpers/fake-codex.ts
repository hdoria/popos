// A stand-in for Codex's app-server: a program that speaks its JSON-RPC as the
// real one did (0.172.0), with the same order of messages. What it answers
// comes from `brain`, in the test's own process. No account is ever signed in
// to and nothing leaves the machine.
import { chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

import { isRecord } from "../../src/core/ai/service";
import { listen } from "./fake-claude";
import { Gate } from "./gate";

export interface FakeCodexCall {
  args: string[];
  env: Record<string, string>;
  // What the account's folder keeps of its sign-in.
  account: string;
  files: Record<string, string>;
  thread: Record<string, unknown>;
  input: { type: string; text?: string; url?: string }[];
}

export interface FakeCodexAnswer {
  text?: string;
  // Writes this much, then `answer` gives the rest.
  goesOn?: boolean;
  commentary?: string;
  calls?: { name: string; arguments: unknown }[];
  // The tools it says the model has, when not the ones it was given.
  given?: string[];
  // An item of a tool of its own.
  own?: string;
  // What it had answered when its connection broke, before it asks again.
  broken?: string;
  error?: unknown;
  // The plan's windows: percent used, of 300 minutes and of a week.
  used?: [number, number];
  // Begins to answer, loses its connection and asks again: `answer` gives the
  // next one.
  again?: boolean;
  // Renews its sign-in before it goes on. It says nothing of that.
  renews?: boolean;
  // Begins to answer, starts a process of its own and says no more.
  hang?: boolean;
  // Leaves a process in a group of its own that holds its output open.
  leaves?: boolean;
  // Ends with no answer.
  quits?: boolean;
  // Megabytes it says with no line's end, and then waits.
  floods?: number;
}

// How it says whether its folder is signed in: as it is, not at all because it
// left, with an error, or once it renewed its sign-in.
export type FakeStatus = "said" | "quits" | "fails" | "renews";

// What it says of the settings it runs with: the layers that are not the
// server's own, and what its workspace requires. Null for an error in place of
// an answer.
export interface FakeSettings {
  layers?: { config: object; type: string }[] | null;
  requirements?: object | "fails" | null;
  // It leaves out the options it was started with.
  given?: false;
  // How its folder reads when its provider is another.
  signedIn?: false;
}

// What the person does at the page: an account's name, or null to refuse.
export type FakeSignIn = (n: number) => Promise<string | null> | string | null;

// The person at the page, who acts when the test says: before the program asks
// what they did counts too.
export class Person {
  private readonly acted = new Gate();
  private name: string | null = null;

  readonly signIn = async (): Promise<string | null> => {
    await this.acted.passed();
    return this.name;
  };

  acts(name: string | null): void {
    this.name = name;
    this.acted.open();
  }
}

export const DEVICE_PAGE = "https://auth.openai.com/codex/device";
export const USER_CODE = "ABCD-12345";
export const RENEWS = 1_900_000_000;

const SCRIPT = String.raw`
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const file = process.env.CODEX_HOME + "/auth.json";
const ask = async (what, body) => await (await fetch("BRAIN_URL/" + what, { method: "POST", body: JSON.stringify(body) })).json();
if (args[0] === "logout") {
  await ask("logout", existsSync(file) ? readFileSync(file, "utf-8") : "");
  rmSync(file, { force: true });
  process.exit(0);
}
if (args[0] !== "app-server") process.exit(2);
const setting = (name) => JSON.parse((args.find((a) => a.startsWith(name + "=")) ?? "=null").slice(name.length + 1));
const read = (f) => (f !== null && existsSync(f) ? readFileSync(f, "utf-8") : "");
const say = (v) => process.stdout.write(JSON.stringify(v) + "\n");
const tell = (method, params) => say({ method, params });
let ready = 0;
let silent = [];
let thread;
const turn = async (input) => {
  tell("turn/started", {});
  const given = thread.dynamicTools.map((t) => t.name);
  const model = async () => await ask("turn", {
    account: read(file), args, env: process.env, input, thread,
    files: { catalog: read(setting("model_catalog_json")), authorities: read(process.env.CODEX_CA_CERTIFICATE) },
  });
  const begins = () => tell("item/agentMessage/delta", { itemId: "m", delta: "H" });
  const breaks = () => tell("error", { error: { message: "Reconnecting... 1/5", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } }, willRetry: true });
  let answer = await model();
  while (answer.again) {
    begins();
    breaks();
    answer = await model();
  }
  if (answer.renews) writeFileSync(file, read(file) + " renewed");
  const item = (item) => tell("rawResponseItem/completed", { item });
  const tools = answer.given ?? given;
  if (tools.length > 0) item({ type: "additional_tools", role: "developer", tools: [{ type: "namespace", name: "functions", tools: tools.map((name) => ({ type: "function", name })) }] });
  item({ type: "message", role: "developer", content: [{ type: "input_text", text: thread.baseInstructions }] });
  item({ type: "message", role: "user", content: input });
  for (const method of ["item/started", "item/completed"]) {
    if (!silent.includes(method)) tell(method, { item: { type: "userMessage", content: input } });
  }
  if (answer.leaves) {
    const child = spawn("/bin/sleep", ["300"], { detached: true, env: answer.hang ? {} : process.env, stdio: ["ignore", "inherit", "inherit"] });
    child.unref();
    writeFileSync(process.env.CODEX_HOME + "/stray.pid", String(child.pid));
  }
  if (answer.quits) process.exit(1);
  if (answer.floods) {
    for (let mb = 0; mb < answer.floods; mb += 1) {
      if (!process.stdout.write("x".repeat(1024 * 1024))) await new Promise((r) => process.stdout.once("drain", r));
    }
    return;
  }
  if (answer.hang) {
    begins();
    const child = spawn("sleep", ["300"], { stdio: "ignore" });
    writeFileSync(process.env.CODEX_HOME + "/child.pid", String(child.pid));
    return;
  }
  const limits = () => tell("account/rateLimits/updated", { rateLimits: answer.used
    ? { limitId: "codex", planType: "plus", primary: { usedPercent: answer.used[0], windowDurationMins: 300, resetsAt: RENEWS_AT }, secondary: { usedPercent: answer.used[1], windowDurationMins: 10080, resetsAt: RENEWS_AT + 1000 } }
    : { limitId: "codex", planType: null, primary: null, secondary: null } });
  if (answer.error) {
    limits();
    tell("error", { error: { message: "raw words of the program", codexErrorInfo: answer.error }, willRetry: false });
    tell("turn/completed", { turn: { status: "failed" } });
    return;
  }
  item({ type: "reasoning", summary: [] });
  const starts = (id, phase) => tell("item/started", { item: { type: "agentMessage", id, text: "", phase } });
  if (answer.commentary) {
    starts("c", "commentary");
    tell("item/agentMessage/delta", { itemId: "c", delta: answer.commentary });
  }
  if (answer.commentary) item({ type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: answer.commentary }] });
  if (answer.broken) {
    item({ type: "message", role: "assistant", content: [{ type: "output_text", text: answer.broken }] });
    breaks();
  }
  if (answer.own) item({ type: answer.own, call_id: "own", status: "completed" });
  let written = "";
  if (answer.goesOn) starts("a", "final_answer");
  while (answer.goesOn) {
    tell("item/agentMessage/delta", { itemId: "a", delta: answer.text });
    written += answer.text;
    answer = await model();
  }
  if (answer.text) item({ type: "message", role: "assistant", content: [{ type: "output_text", text: written + answer.text }] });
  for (const [i, call] of (answer.calls ?? []).entries()) item({ type: "function_call", call_id: "call_" + process.pid + "_" + i, name: call.name, arguments: JSON.stringify(call.arguments) });
  tell("rawResponse/completed", { responseId: "r", usage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 } });
  if (answer.calls) {
    say({ id: "tool", method: "item/tool/call", params: { tool: answer.calls[0].name, arguments: answer.calls[0].arguments } });
    return;
  }
  limits();
  tell("turn/completed", { turn: { status: "completed" } });
};
const answers = {
  getAuthStatus: async () => {
    const how = await ask("status", {});
    if (how === "quits") process.exit(1);
    if (how === "renews") writeFileSync(file, read(file) + " renewed");
    if (how === "fails") throw new Error("raw words of the program");
    const { signedIn = existsSync(file) } = (await ask("settings", {})) ?? {};
    return { authMethod: signedIn ? "chatgpt" : null, authToken: null };
  },
  "config/read": async ({ includeLayers }) => {
    const { given, layers = [] } = (await ask("settings", {})) ?? { layers: null };
    if (layers === null) throw new Error("raw words of the program");
    const layer = ({ config, type }) => ({ name: { type }, version: "1", config, disabledReason: null });
    const own = [{ config: { web_search: "disabled" }, type: "sessionFlags" }, { config: {}, type: "user" }, { config: {}, type: "system" }];
    return { config: {}, origins: {}, layers: includeLayers ? (given === false ? layers : [...layers, ...own]).map(layer) : null };
  },
  "configRequirements/read": async () => {
    const { requirements = null } = (await ask("settings", {})) ?? {};
    if (requirements === "fails") throw new Error("raw words of the program");
    return { requirements, supportsIndependentSpeedModes: true };
  },
  initialize: ({ capabilities }) => { silent = capabilities.optOutNotificationMethods ?? []; return { userAgent: "stand-in" }; },
  "account/read": async () => {
    if (await ask("account", {}) === "renews") writeFileSync(file, read(file) + " renewed");
    return { requiresOpenaiAuth: true, account: existsSync(file) ? { type: "chatgpt", email: "ana@example.com", planType: "plus" } : null };
  },
  "account/login/start": async (params) => {
    const how = await ask("page", {});
    if (how === "quits") process.exit(1);
    if (how === "fails") throw new Error("raw words of the program");
    if (params.type !== "chatgptDeviceCode") throw new Error("not the sign-in with a code");
    const wait = async () => {
      const name = await ask("login", {});
      if (name !== null) writeFileSync(file, name, { mode: 0o600 });
      tell("account/login/completed", { loginId: "l", success: name !== null, error: name === null ? "raw words of the program" : null });
    };
    void wait();
    return { type: "chatgptDeviceCode", loginId: "l", verificationUrl: "PAGE_URL", userCode: "USER_CODE" };
  },
  "thread/start": async (params) => {
    if (await ask("thread", {}) === "renews") writeFileSync(file, read(file) + " renewed");
    thread = params;
    return { thread: { id: "t" } };
  },
  "turn/start": (params) => { void turn(params.input); return { turn: { id: "u" } }; },
};
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.method === "initialized") { ready += 1; continue; }
  if (message.method === undefined) { await ask("answered", {}); continue; }
  if (message.method !== "initialize" && ready !== 1) { say({ id: message.id, error: { message: "Not initialized" } }); continue; }
  try {
    say({ id: message.id, result: await answers[message.method](message.params ?? {}) });
  } catch (error) {
    say({ id: message.id, error: { message: error.message } });
  }
}
`;

export interface FakeCodex {
  bin: string;
  // Every call so far, oldest first.
  calls: FakeCodexCall[];
  // The sign-ins it ended, and the tools' calls someone answered.
  signedOut: string[];
  answered: number;
  close: () => void;
}

const isCall = (v: unknown): v is FakeCodexCall =>
  isRecord(v) && Array.isArray(v.input) && isRecord(v.thread);

// Writes the program in `dir`. `o.answer` is asked for each call.
export async function fakeCodex(
  dir: string,
  o: {
    answer: (
      call: FakeCodexCall,
      n: number
    ) => FakeCodexAnswer | Promise<FakeCodexAnswer>;
    signIn: FakeSignIn;
    // Asked each time it is to say whether its folder is signed in.
    status?: () => FakeStatus | Promise<FakeStatus>;
    // Asked each time a conversation begins, before the model is.
    begins?: () => FakeStatus | Promise<FakeStatus>;
    // Asked each time it is to say whose account it is, which it does once it
    // asked OpenAI about it.
    settles?: () => FakeStatus | Promise<FakeStatus>;
    // Asked each time it is to show the page.
    page?: () => FakeStatus;
    // Asked each time it is to say what it runs with.
    settings?: () => FakeSettings;
  }
): Promise<FakeCodex> {
  const calls: FakeCodexCall[] = [];
  let signIns = 0;
  const fake: FakeCodex = {
    answered: 0,
    bin: path.join(dir, "codex.mjs"),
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
      case "/logout": {
        fake.signedOut.push(String(asked));
        return null;
      }
      case "/status": {
        return (await o.status?.()) ?? "said";
      }
      case "/thread": {
        return (await o.begins?.()) ?? "said";
      }
      case "/account": {
        return (await o.settles?.()) ?? "said";
      }
      case "/page": {
        return o.page?.() ?? "said";
      }
      case "/settings": {
        return o.settings?.() ?? {};
      }
      case "/answered": {
        fake.answered += 1;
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
    `#!${process.execPath}\n${SCRIPT.replaceAll("BRAIN_URL", url)
      .replaceAll("RENEWS_AT", String(RENEWS))
      .replace("PAGE_URL", DEVICE_PAGE)
      .replace("USER_CODE", USER_CODE)}`
  );
  chmodSync(fake.bin, 0o755);
  return fake;
}
