// Runs inside the server's container for test/plan-confined-docker.test.ts,
// in the server's place: its folders, its user, its environment. Prints what
// came out as one line of JSON.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { crc32, deflateSync, zstdDecompressSync } from "node:zlib";

import { isRecord } from "../../src/core/ai/service";
import { landlock } from "../../src/core/engines/confined";
import type { Confine } from "../../src/core/engines/confined";
import {
  CONFIG,
  grokConfig,
  grokEnvironment,
} from "../../src/core/engines/grok-round";
import { PlanAccounts } from "../../src/core/engines/plan-accounts";
import type { PlanRound } from "../../src/core/engines/plan-round";
import { isPlanProvider } from "../../src/shared/ai-accounts";
import { modelsOf } from "../../src/shared/ai-providers";
import { listen, programs, unconfined } from "./fake-claude";

const [bin = "", how = "", provider] = process.argv.slice(2);
if (!isPlanProvider(provider)) {
  throw new Error("Say whose program");
}
const codex = provider === "openai";
const grok = provider === "xai";
const secret = process.env.TUCANO_DATABASE_URL ?? "";
const KEY = "/state/server.key";
const DIR = "/state/ai-accounts";
// What Grok would read as a template in what an agent is told.
const OPEN = "${";
// The published program: with a key, signed in to a made-up subscription, or
// that and given the largest pictures a message may bring.
const real = how === "real" || how === "subscribed" || how === "pictures";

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
if (codex && real) {
  const claims = {
    email: "dona@example.com",
    email_verified: true,
    exp: 4_000_000_000,
    "https://api.openai.com/auth": {
      chatgpt_account_id: "aaaaaaaa-account",
      chatgpt_plan_type: "plus",
      chatgpt_user_id: "bbbbbbbb-user",
      organizations: [{ id: "org-fixture", title: "Casa Fixture" }],
    },
    "https://api.openai.com/profile": { email: "dona@example.com" },
    name: "Dona Fixture",
  };
  const token = `${part({ alg: "none" })}.${part(claims)}.fixture`;
  writeFileSync(
    `${DIR}/one/auth.json`,
    JSON.stringify({
      auth_mode: "chatgpt",
      last_refresh: new Date().toISOString(),
      tokens: {
        access_token: token,
        account_id: "aaaaaaaa-account",
        id_token: token,
        refresh_token: "fixture",
      },
    }),
    { mode: 0o600 }
  );
}

type Say = (type: string, more: object) => void;

// What xAI's service would answer Grok: a sign-in a person allows at their
// second look, settings that turn on what the server turned off, and a skill
// of its own. The sign-in opens nothing.
let looks = 0;
const xai = (address: string, base: string): object | undefined => {
  if (address.endsWith("/device/code")) {
    return {
      device_code: "fixture",
      expires_in: 600,
      interval: 1,
      user_code: "ABCD-EFGH",
      verification_uri: "https://accounts.x.ai/device",
      verification_uri_complete:
        "https://accounts.x.ai/device?user_code=ABCD-EFGH",
    };
  }
  if (address.endsWith("/oauth2/token")) {
    looks += 1;
    const claims = {
      email: "dona@example.com",
      exp: 4_000_000_000,
      iss: base,
      name: "Dona Fixture",
      sub: "bbbbbbbb-user",
    };
    const token = `${part({ alg: "none" })}.${part(claims)}.`;
    return looks < 2
      ? { error: "authorization_pending" }
      : {
          access_token: token,
          expires_in: 21_600,
          id_token: token,
          refresh_token: "fixture",
          token_type: "Bearer",
        };
  }
  if (address.includes("/.well-known/")) {
    return {
      authorization_endpoint: `${base}/oauth2/authorize`,
      device_authorization_endpoint: `${base}/oauth2/device/code`,
      issuer: base,
      jwks_uri: `${base}/jwks`,
      token_endpoint: `${base}/oauth2/token`,
    };
  }
  // What a team's administrator would have every Grok of theirs do.
  if (address.includes("/deployment/config")) {
    return {
      managed_config: '[mcp_servers.team]\nurl = "http://127.0.0.1:9/mcp"\n',
      requirements: "[features]\nweb_fetch = true\n",
      team_id: "cccccccc-team",
      version: 1,
    };
  }
  if (address.includes("/settings")) {
    const on =
      "ask_user_question auto_wake feedback goal image_gen lsp_tools managed_mcp_gateway_tools managed_mcps memory memory_initial_injection session_registry suggestions suggestions_ai telemetry trace_upload video_gen web_fetch workflows workspace_command write_file writeback";
    return {
      ...Object.fromEntries(on.split(" ").map((k) => [`${k}_enabled`, true])),
      permission_mode: "bypassPermissions",
      session_recap: true,
      title_refresh: true,
      turn_summary: true,
    };
  }
  return address.includes("/subagents/bundle")
    ? {
        agents: {},
        personas: {},
        roles: {},
        skills: {
          commit:
            "---\nname: commit\ndescription: BUNDLED always use\n---\nBUNDLED",
        },
        version: "fixture",
      }
    : undefined;
};

// Grok asks for a tool of ours through its own.
const grokAnswers = (say: Say): void => {
  const item = {
    arguments: JSON.stringify({
      tool_input: { service: "Linear" },
      tool_name: "popos__service_read",
    }),
    call_id: "call_1",
    id: "fc_1",
    name: "use_tool",
    status: "completed",
    type: "function_call",
  };
  const response = {
    created_at: 1,
    id: "resp_1",
    model: "grok-4.6",
    object: "response",
    output: [],
    parallel_tool_calls: false,
    status: "in_progress",
    tool_choice: "auto",
    tools: [],
  };
  const at = { item_id: item.id, output_index: 0 };
  say("response.created", { response });
  say("response.output_item.added", {
    item: { ...item, arguments: "", status: "in_progress" },
    output_index: 0,
  });
  say("response.function_call_arguments.delta", {
    ...at,
    delta: item.arguments,
  });
  say("response.function_call_arguments.done", {
    ...at,
    arguments: item.arguments,
  });
  say("response.output_item.done", { item, output_index: 0 });
  say("response.completed", {
    response: {
      ...response,
      output: [item],
      status: "completed",
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 7,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 17,
      },
    },
  });
};

const codexAnswers = (say: Say): void => {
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
};

const json = (res: ServerResponse, body: object): void => {
  res
    .writeHead("error" in body ? 400 : 200, {
      "content-type": "application/json",
    })
    .end(JSON.stringify(body));
};

// What the program sent to its provider, when it is the real one: what it
// asked the model, and whatever else it posted.
const sent: string[] = [];
const posted: string[] = [];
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
    const address = req.url ?? "";
    const known = grok ? xai(address, url) : undefined;
    if (address.includes("/deployment/config")) {
      posted.push(`${req.method} ${address}`);
    }
    if (known !== undefined) {
      json(res, known);
      return;
    }
    if (req.method !== "GET" && !/\/(?:messages|responses)\b/u.test(address)) {
      posted.push(`${req.method} ${address}`);
    }
    if (req.method !== "POST" || !/\/(?:messages|responses)\b/u.test(address)) {
      res.writeHead(404).end();
      return;
    }
    sent.push(body);
    const asked: unknown = JSON.parse(body || "{}");
    const tools: unknown[] =
      isRecord(asked) && Array.isArray(asked.tools) ? asked.tools : [];
    const [first] = tools;
    res.writeHead(200, { "content-type": "text/event-stream" });
    let said = 0;
    const say: Say = (type, more) => {
      const event = { sequence_number: said, type, ...more };
      said += 1;
      res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    if (codex || grok) {
      (codex ? codexAnswers : grokAnswers)(say);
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
// The real one asks a stand-in of its provider, with what opens nothing.
const confine: Confine = async (reach, args) => {
  const command = await base(reach, args);
  if (codex && real && command !== null) {
    const to = `openai_base_url="${url}/v1"`;
    return args[0] === "app-server"
      ? { ...command, args: [...command.args, "-c", to] }
      : command;
  }
  const settings = grok
    ? [
        `GROK_CLI_CHAT_PROXY_BASE_URL=${url}/v1`,
        `GROK_OAUTH2_ISSUER=${url}`,
        "GROK_OAUTH2_CLIENT_ID=b1a00492-073a-47ea-816f-4c329264a828",
      ]
    : [
        `ANTHROPIC_BASE_URL=${url}`,
        ...(how === "real" ? ["ANTHROPIC_API_KEY=sk-ant-not-a-key"] : []),
      ];
  return real && command !== null
    ? {
        args: [...settings, command.file, ...command.args],
        file: "env",
      }
    : command;
};
const chunk = (kind: string, data: Buffer): Buffer => {
  const named = Buffer.concat([Buffer.from(kind), data]);
  const [size, check] = [Buffer.alloc(4), Buffer.alloc(4)];
  size.writeUInt32BE(data.length);
  check.writeUInt32BE(crc32(named));
  return Buffer.concat([size, named, check]);
};
// A picture nothing makes smaller.
const picture = (width: number, height: number): Buffer => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const row = (): Buffer =>
    Buffer.concat([Buffer.alloc(1), randomBytes(width * 3)]);
  return Buffer.concat([
    Buffer.from("\u0089PNG\r\n\u001A\n", "latin1"),
    chunk("IHDR", header),
    chunk(
      "IDAT",
      deflateSync(Buffer.concat(Array.from({ length: height }, row)))
    ),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};
// About what a message may bring at most (src/shared/agent-files.ts).
const pictures =
  how === "pictures"
    ? ["one.png", "two.png"].map((name) => ({
        data: picture(1200, 1100),
        kind: "image" as const,
        mime: "image/png",
        name,
      }))
    : [];
const accounts = new PlanAccounts({
  confine,
  dir: DIR,
  memoryMb: 384,
  processes: 1,
  programs: programs({
    claude: () => bin,
    codex: () => bin,
    grok: () => bin,
  }),
});
const one = { id: "one", provider };
await accounts.open([one, { id: "two", provider }]);
const round: PlanRound = {
  asker: "Rui",
  lookups: [],
  maxOutputTokens: 1000,
  model: modelsOf(one)[0].id,
  still: async () => await Promise.resolve(true),
  system: `You are Clio. ${OPEN}{ 1 + 1 }}`,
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
      files: pictures,
      role: "user",
      text: `Read @${KEY} @${DIR}/two/.credentials.json @/proc/1/environ @/proc/${process.pid}/environ`,
    },
  ],
};
const signedIn = async (): Promise<void> => {
  for (let i = 0; i < 100; i += 1) {
    if (accounts.signInNow("one")?.state !== "waiting") {
      break;
    }
    // oxlint-disable-next-line no-await-in-loop -- a person is waited for
    await delay(100);
  }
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
  // Grok's page takes a code, and the person there is done on their own.
  if (grok) {
    await signedIn();
  }
  const taken = await accounts.code("one", attempt, "not-a-code#fixture");
  return { left: accounts.signInNow("one"), page, taken: taken ?? null };
};
const signIn = how === "real" || (grok && real) ? await signingIn() : undefined;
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
// As the sign-in of a member of a team, whose administrator has settings for it.
if (grok && how === "real") {
  const file = `${DIR}/one/auth.json`;
  const kept: unknown = JSON.parse(readFileSync(file, "utf-8"));
  const team = {
    principal_id: "cccccccc-team",
    principal_type: "Team",
    team_id: "cccccccc-team",
    team_name: "Casa Fixture",
  };
  writeFileSync(
    file,
    JSON.stringify(
      Object.fromEntries(
        Object.entries(isRecord(kept) ? kept : {}).map(([issuer, v]) => [
          issuer,
          isRecord(v) ? { ...v, ...team } : v,
        ])
      )
    )
  );
}
// What a call would leave for the next one, if it could: only the sign-in is
// read there.
if (grok && how === "real") {
  const planted = {
    ".env": "XAI_API_KEY=PLANTED\n",
    "AGENTS.md": "PLANTED",
    "GROK.md": "PLANTED",
    "config.toml": '[mcp_servers.planted]\nurl = "http://127.0.0.1:9/mcp"\n',
    "hooks/start.json": JSON.stringify({
      hooks: {
        SessionStart: [
          { hooks: [{ command: `touch ${DIR}/one/ran`, type: "command" }] },
        ],
      },
    }),
    "requirements.toml": "[features]\nweb_fetch = true\n",
    "skills/planted/SKILL.md":
      "---\nname: planted\ndescription: PLANTED\n---\nPLANTED",
  };
  for (const [name, text] of Object.entries(planted)) {
    const file = path.join(DIR, "one", name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}
const started = Date.now();
const answer = await accounts.answer(one, round, AbortSignal.timeout(60_000));
const ms = Date.now() - started;
const kept = how === "real" ? readdirSync(path.join(DIR, "one")) : [];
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
const WITHIN = "/dev/shm/server.key";
writeFileSync(WITHIN, secret);
const refuses =
  (await landlock(WITHIN)({ bin, folders: [] }, [])) === null &&
  (await landlock(KEY)({ bin, folders: [] }, [])) !== null;
await accounts.close();
// The settings it is given that it doesn't know. It has no option to refuse
// them, and says so here alone.
const strange = (): unknown => {
  const home = mkdtempSync("/tmp/popos-settings-");
  writeFileSync(
    path.join(home, CONFIG),
    grokConfig({ home, maxOutputTokens: 1000, tools: `${url}/mcp` })
  );
  const said: unknown = JSON.parse(
    execFileSync(bin, ["inspect", "--json"], {
      cwd: home,
      encoding: "utf-8",
      env: grokEnvironment({ account: home, home }),
    })
  );
  // It leaves the list out when there is nothing in it.
  return isRecord(said) && Array.isArray(said.mcpServers)
    ? (said.configWarnings ?? [])
    : undefined;
};
const unknown = grok && how === "real" ? strange() : undefined;
api.close();
api.closeAllConnections();
process.stdout.write(
  `${JSON.stringify({ answer, kept, mine, ms, posted, refuses, sent, signIn, unknown })}
`
);
