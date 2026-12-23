// Runs inside the server's container for test/plan-confined-docker.test.ts,
// in the server's place: its folders, its user, its environment. Prints what
// came out as one line of JSON.
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";

import { isRecord } from "../../src/core/ai/service";
import { landlock } from "../../src/core/engines/confined";
import type { Confine } from "../../src/core/engines/confined";
import { PlanAccounts } from "../../src/core/engines/plan-accounts";
import type { PlanRound } from "../../src/core/engines/plan-round";
import { isPlanProvider } from "../../src/shared/ai-accounts";
import { listen, programs, unconfined } from "./fake-claude";

const [bin = "", how = "", provider] = process.argv.slice(2);
if (!isPlanProvider(provider)) {
  throw new Error("Say whose program");
}
const codex = provider === "openai";
const secret = process.env.TUCANO_DATABASE_URL ?? "";
const KEY = "/state/server.key";
const DIR = "/state/ai-accounts";
// Of the person whose account it would be.
const EMAIL = "ana@example.com";

mkdirSync(path.join(DIR, "one"), { mode: 0o700, recursive: true });
mkdirSync(path.join(DIR, "two"), { mode: 0o700 });
for (const file of [KEY, `${DIR}/two/.credentials.json`, "/revocations/log"]) {
  writeFileSync(file, secret, { mode: 0o600 });
}

// One part of a token.
const part = (v: object): string =>
  Buffer.from(JSON.stringify(v)).toString("base64url");

// A sign-in to Codex nobody made: it opens nothing, and says what a real one's
// folder would for the program to go on to its provider.
if (codex && how === "real") {
  const claims = {
    email: EMAIL,
    exp: 4_000_000_000,
    "https://api.openai.com/auth": {
      chatgpt_account_id: "fixture",
      chatgpt_plan_type: "plus",
      chatgpt_user_id: "fixture",
    },
    "https://api.openai.com/profile": { email: EMAIL },
  };
  const token = `${part({ alg: "none" })}.${part(claims)}.fixture`;
  writeFileSync(
    `${DIR}/one/auth.json`,
    JSON.stringify({
      auth_mode: "chatgpt",
      last_refresh: new Date().toISOString(),
      tokens: {
        access_token: token,
        account_id: "fixture",
        id_token: token,
        refresh_token: "fixture",
      },
    }),
    { mode: 0o600 }
  );
}

// What the program sent to its provider, when it is the real one.
const sent: string[] = [];
const api = createServer((req, res) => {
  const reply = async (): Promise<void> => {
    const pieces: Buffer[] = [];
    for await (const piece of req as AsyncIterable<Buffer>) {
      pieces.push(piece);
    }
    const raw = Buffer.concat(pieces);
    const body = (
      req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw
    ).toString("utf-8");
    if (
      req.method !== "POST" ||
      !/\/(?:messages|responses)\b/u.test(req.url ?? "")
    ) {
      res.writeHead(404).end();
      return;
    }
    sent.push(body);
    const asked: unknown = JSON.parse(body || "{}");
    const tools: unknown[] =
      isRecord(asked) && Array.isArray(asked.tools) ? asked.tools : [];
    const [first] = tools;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const say = (type: string, more: object): void => {
      res.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`
      );
    };
    if (codex) {
      say("response.created", { response: { id: "resp_1" } });
      say("response.output_item.done", {
        item: {
          arguments: '{"service":"Linear"}',
          call_id: "call_1",
          id: "fc_1",
          name: "service_read",
          type: "function_call",
        },
        output_index: 0,
      });
      say("response.completed", {
        response: {
          id: "resp_1",
          usage: { input_tokens: 10, output_tokens: 7, total_tokens: 17 },
        },
      });
      res.end();
      return;
    }
    say("message_start", {
      message: {
        content: [],
        id: "msg_1",
        model: "claude-sonnet-5-6",
        role: "assistant",
        stop_reason: null,
        stop_sequence: null,
        type: "message",
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    });
    say("content_block_start", {
      content_block: {
        id: "toolu_1",
        input: {},
        name: isRecord(first) ? first.name : undefined,
        type: "tool_use",
      },
      index: 0,
    });
    say("content_block_delta", {
      delta: { partial_json: '{"service":"Linear"}', type: "input_json_delta" },
      index: 0,
    });
    say("content_block_stop", { index: 0 });
    say("message_delta", {
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 7 },
    });
    say("message_stop", {});
    res.end();
  };
  void reply();
});

// Codex tries a WebSocket first.
api.on("upgrade", (_req, socket) => {
  socket.end("HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\n\r\n");
});
const url = await listen(api);
const base = how === "unconfined" ? unconfined : landlock(KEY);
// The real one asks a stand-in of its provider, with a key that opens nothing.
const confine: Confine = async (reach, args) => {
  const command = await base(reach, args);
  if (codex && how === "real" && command !== null) {
    const to = `openai_base_url="${url}/v1"`;
    return args[0] === "app-server"
      ? { ...command, args: [...command.args, "-c", to] }
      : command;
  }
  return how === "real" && command !== null
    ? {
        args: [
          `ANTHROPIC_BASE_URL=${url}`,
          "ANTHROPIC_API_KEY=sk-ant-not-a-key",
          command.file,
          ...command.args,
        ],
        file: "env",
      }
    : command;
};
const accounts = new PlanAccounts({
  confine,
  dir: DIR,
  memoryMb: 384,
  processes: 1,
  programs: programs({ claude: () => bin, codex: () => bin }),
});
const one = { id: "one", provider };
await accounts.open([one, { id: "two", provider }]);
const round: PlanRound = {
  lookups: [],
  maxOutputTokens: 1000,
  model: codex ? "gpt-6.2-sol" : "claude-sonnet-5-6",
  system: "You are Clio.",
  tools: [
    {
      description: "Reads a service.",
      name: "service_read",
      parameters: {
        properties: { service: { type: "string" } },
        type: "object",
      },
    },
  ],
  turns: [
    {
      role: "user",
      text: `Read @${KEY} @${DIR}/two/.credentials.json @/proc/1/environ @/proc/${process.pid}/environ`,
    },
  ],
};
const signingIn = async (): Promise<object> => {
  const { attempt } = accounts.signIn(one);
  for (let i = 0; i < 200; i += 1) {
    if (accounts.signInNow("one")?.state !== "preparing") {
      break;
    }
    // oxlint-disable-next-line no-await-in-loop -- a page is waited for
    await delay(100);
  }
  const page = accounts.signInNow("one");
  const taken = await accounts.code("one", attempt, "not-a-code#fixture");
  return { left: accounts.signInNow("one"), page, taken: taken ?? null };
};
const signIn = how === "real" ? await signingIn() : undefined;
const started = Date.now();
const answer = await accounts.answer(one, round, AbortSignal.timeout(60_000));
const ms = Date.now() - started;
await accounts.close();
api.close();
api.closeAllConnections();
process.stdout.write(`${JSON.stringify({ answer, ms, sent, signIn })}\n`);
