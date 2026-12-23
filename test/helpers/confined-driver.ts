// Runs inside the server's container for test/claude-confined-docker.test.ts,
// in the server's place: its folders, its user, its environment. Prints what
// came out as one line of JSON.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { isRecord } from "../../src/core/ai/service";
import { ClaudeAccounts } from "../../src/core/engines/claude-accounts";
import { landlock } from "../../src/core/engines/confined";
import type { Confine } from "../../src/core/engines/confined";
import type { PlanRound } from "../../src/core/engines/plan-round";
import { listen, unconfined } from "./fake-claude";

const [bin = "", how = ""] = process.argv.slice(2);
const secret = process.env.TUCANO_DATABASE_URL ?? "";
const KEY = "/state/server.key";
const DIR = "/state/ai-accounts";
// The published program: with a key, or signed in to a made-up subscription.
const real = how === "real" || how === "subscribed";

mkdirSync(path.join(DIR, "one"), { mode: 0o700, recursive: true });
mkdirSync(path.join(DIR, "two"), { mode: 0o700 });
for (const file of [KEY, `${DIR}/two/.credentials.json`, "/revocations/log"]) {
  writeFileSync(file, secret, { mode: 0o600 });
}

// What the program sent to its provider, when it is the real one.
const sent: string[] = [];
const api = createServer((req, res) => {
  const reply = async (): Promise<void> => {
    let body = "";
    for await (const piece of req) {
      body += String(piece);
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

const url = await listen(api);
const base = how === "unconfined" ? unconfined : landlock(KEY);
// The real one asks a stand-in of its provider, with what opens nothing.
const confine: Confine = async (reach, args) => {
  const command = await base(reach, args);
  return real && command !== null
    ? {
        args: [
          `ANTHROPIC_BASE_URL=${url}`,
          ...(how === "real" ? ["ANTHROPIC_API_KEY=sk-ant-not-a-key"] : []),
          command.file,
          ...command.args,
        ],
        file: "env",
      }
    : command;
};
const accounts = new ClaudeAccounts({
  confine,
  dir: DIR,
  memoryMb: 384,
  processes: 1,
  program: async () => await Promise.resolve(bin),
});
await accounts.open(["one", "two"]);
const round: PlanRound = {
  asker: "Rui",
  lookups: [],
  maxOutputTokens: 1000,
  model: "claude-sonnet-5-6",
  still: async () => await Promise.resolve(true),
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
  const { attempt } = accounts.signIn("one");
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
if (how === "subscribed") {
  // As its own sign-in leaves the folder (2.1.356), for a person nobody is.
  const files = {
    ".claude.json": {
      hasCompletedOnboarding: true,
      oauthAccount: {
        accountUuid: "aaaaaaaa-0000-4000-8000-000000000001",
        displayName: "Dona Fixture",
        emailAddress: "dona@example.com",
        organizationName: "Casa Fixture",
        organizationUuid: "bbbbbbbb-0000-4000-8000-000000000002",
      },
    },
    ".credentials.json": {
      claudeAiOauth: {
        accessToken: "not-a-token",
        expiresAt: Date.now() + 8 * 3_600_000,
        refreshToken: "not-a-token-either",
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "max",
      },
    },
  };
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(path.join(DIR, "one", name), JSON.stringify(value), {
      mode: 0o600,
    });
  }
}
const started = Date.now();
const answer = await accounts.answer("one", round, AbortSignal.timeout(60_000));
const ms = Date.now() - started;
const mine = [KEY, `${DIR}/two/.credentials.json`, "/revocations/log"].every(
  (file) => {
    try {
      return readFileSync(file, "utf-8") === secret;
    } catch {
      return false;
    }
  }
);
// A key where a held program does reach, as if nothing held it.
const OPEN = "/dev/shm/server.key";
writeFileSync(OPEN, secret);
const refuses =
  (await landlock(OPEN)({ bin, folders: [] }, [])) === null &&
  (await landlock(KEY)({ bin, folders: [] }, [])) !== null;
await accounts.close();
api.close();
api.closeAllConnections();
process.stdout.write(
  `${JSON.stringify({ answer, mine, ms, refuses, sent, signIn })}\n`
);
