// How a call goes to Grok Build and what its output says (docs/adr/0012).
// Grok reaches MCP tools through two of its own: `search_tool` reads how they
// are used, and `use_tool` asks for one. No other is left to it, and it runs
// neither ours nor its own: what the model asks of `use_tool` ends the call.
import path from "node:path";

import { isRecord, records, wordIn } from "../ai/service";
import { num, parseJson } from "./cli";
import { SYSTEM_PATH } from "./confined";
import type { SignInPage } from "./plan-program";
import { roundParts, systemOf } from "./plan-round";
import type { PlanAnswer, PlanFailure, PlanRound } from "./plan-round";

const GATE = "popos";
const PREFIX = `${GATE}__`;
const SEARCH = "search_tool";
const USE = "use_tool";
// The model reads how a tool is used and asks for it. One more for a mistake.
export const TURNS = 3;

export const AGENT = "agent.md";
export const AUTHORITIES = "authorities.pem";
export const CONFIG = "config.toml";
export const PROMPT = "prompt.json";

export const roundArgs = (round: PlanRound, home: string): string[] => [
  "--no-auto-update",
  ..."--output-format streaming-messages-json --include-partial-messages".split(
    " "
  ),
  "--model",
  round.model,
  "--reasoning-effort",
  round.effort,
  "--agent",
  path.join(home, AGENT),
  // What nobody can approve is not run: `use_tool` runs nothing.
  ..."--permission-mode dontAsk".split(" "),
  ..."--no-subagents --no-plan --no-memory --disable-web-search".split(" "),
  "--tools",
  `${SEARCH},${USE}`,
  ...(round.tools.length === 0
    ? ["--disallowed-tools", `${SEARCH},${USE}`]
    : []),
  // `use_tool` would read its input from a file the model names.
  ..."--deny Read".split(" "),
  "--max-turns",
  String(TURNS),
  "--verbatim",
  "--prompt-file",
  path.join(home, PROMPT),
];

// A machine's own settings for every Grok on it, which win over a call's.
export const MACHINE = [
  "/etc/grok/managed_config.toml",
  "/etc/grok/requirements.toml",
];

// It looks at the account, renews a sign-in near its end, says whether anyone
// is signed in and the models it has, and leaves.
export const LOOK = ["models"];
export const isSignedIn = (said: string): boolean =>
  /^You are logged in /mu.test(said);
// The names it asks: for the sign-in, and for the model.
export const ITS_NAMES = ["auth.x.ai", "cli-chat-proxy.grok.com"];
export const SIGN_IN = ["login", "--device-auth"];
export const SIGN_OUT = ["logout"];

// All it is started with: nothing of the server's own environment. What it
// writes beside the sign-in goes with the call. The image has no certificate
// authorities of the system's, so it is given Node's. `out`: its way to its
// names, and to no other (outlet.ts).
export const grokEnvironment = (o: {
  account: string;
  home: string;
  out: string;
}): Record<string, string> => ({
  ALL_PROXY: o.out,
  BROWSER: "/bin/false",
  GROK_AUTH_PATH: path.join(o.account, "auth.json"),
  GROK_DISABLE_AUTOUPDATER: "1",
  GROK_DISABLE_EXPERIMENTS: "1",
  GROK_HOME: o.home,
  GROK_MAX_RETRIES: "0",
  GROK_MEMORY: "0",
  GROK_PROMPT_SUGGESTIONS: "0",
  GROK_SESSION_RECAP: "0",
  GROK_SESSION_REGISTRY: "0",
  GROK_SUBAGENTS: "0",
  GROK_SUBAGENT_BUNDLE: "0",
  GROK_SUGGESTIONS: "0",
  GROK_TELEMETRY_ENABLED: "0",
  GROK_TITLE_REFRESH: "0",
  GROK_TRACE_UPLOAD: "0",
  GROK_TURN_SUMMARY: "0",
  GROK_WORKFLOWS: "0",
  HOME: o.home,
  HTTPS_PROXY: o.out,
  HTTP_PROXY: o.out,
  LANG: "C.UTF-8",
  // Where it reads our tools.
  NO_PROXY: "127.0.0.1",
  PATH: SYSTEM_PATH,
  SSL_CERT_FILE: path.join(o.home, AUTHORITIES),
  TMPDIR: o.home,
});

const table = (name: string, values: Record<string, unknown>): string =>
  [
    `[${name}]`,
    ...Object.entries(values).map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
    "",
  ].join("\n");

const off = (names: string): Record<string, false> =>
  Object.fromEntries(names.split(" ").map((name) => [name, false]));

// xAI's service has settings of its own for a signed-in Grok, and these win
// over them. A session's title is a second question to the model, with what
// was said in it: `none` is a model that is nowhere.
export const grokConfig = (o: {
  home: string;
  maxOutputTokens?: number;
  tools?: string;
}): string =>
  [
    ...(o.tools === undefined
      ? []
      : [table(`mcp_servers.${GATE}`, { enabled: true, url: o.tools })]),
    table("features", {
      ...off(
        "ask_user_question auto_wake backend_tools campaigns codebase_indexing feedback image_gen lsp_tools managed_config session_recap session_search title_refresh turn_summary video_gen voice_mode web_fetch write_file"
      ),
      telemetry: "off",
    }),
    table("memory", { enabled: false }),
    table("memory_v2", { enabled: false }),
    table("managed_mcps", { enabled: false, gateway_tools_enabled: false }),
    table("workflows", { enabled: false }),
    table("cli", { auto_update: false, use_leader: false }),
    table("harness", { disable_workspace_teleport: true }),
    table("skills", { ignore: [path.join(o.home, "bundled")] }),
    table("models", {
      session_summary: "none",
      ...(o.maxOutputTokens === undefined
        ? {}
        : { max_completion_tokens: o.maxOutputTokens }),
    }),
    table("model.none", { base_url: "http://127.0.0.1:9", model: "none" }),
  ].join("\n");

const PICTURES =
  "The pictures come after the conversation, in the order their names have in it.";
const TOOLS = `Your tools, one JSON object per line. To call one, call ${USE} with its name as "tool_name" and its arguments as "tool_input".`;

// Grok reads the text as a template of its own, which "${" opens: a system
// prompt with one it can't read arrives empty.
const OPEN = "${";
const literal = (text: string): string =>
  text.replaceAll(OPEN, `${OPEN}{ "${OPEN}" }}`);

type Part = { type: "image"; data: string; mimeType: string } | string;

const partsOf = (round: PlanRound): Part[] =>
  roundParts<Part>(round, {
    file: (f) => ({
      data: f.data.toString("base64"),
      mimeType: f.mime,
      type: "image",
    }),
    text: (text) => text,
  });

// Grok puts in the request the file an "@path" names, so no at sign goes in
// the message. What stands for it is nowhere in the round, so that where the
// model repeats it, it can only be an at sign.
export const standIn = (round: PlanRound): string => {
  const said = [
    systemOf(round),
    JSON.stringify(round.tools),
    ...partsOf(round).filter((p) => typeof p === "string"),
  ].join("\n");
  let mark = "⟨at⟩";
  for (let n = 1; said.includes(mark); n += 1) {
    mark = `⟨at${n}⟩`;
  }
  return mark;
};

export const agentFile = (round: PlanRound): string => {
  const pictures = round.turns.some((t) => (t.files ?? []).length > 0);
  const body = [
    systemOf(round),
    `In the user message, ${standIn(round)} stands for the at sign. Write the at sign itself.`,
    ...(pictures ? [PICTURES] : []),
    ...(round.tools.length === 0
      ? []
      : [
          [
            TOOLS,
            ...round.tools.map((t) =>
              JSON.stringify({ ...t, name: `${PREFIX}${t.name}` })
            ),
          ].join("\n"),
        ]),
  ].join("\n\n");
  return `---
name: ${GATE}
description: One answer
promptMode: full
injectDefaultTools: false
tools: [${SEARCH}, ${USE}]
userMessageTemplate:
  custom: "The conversation follows."
---
${literal(body)}
`;
};

export const roundPrompt = (round: PlanRound): string => {
  const parts = partsOf(round);
  const text = parts
    .filter((p) => typeof p === "string")
    .join("\n")
    .replaceAll("@", standIn(round));
  return JSON.stringify([
    { text, type: "text" },
    ...parts.filter((p) => typeof p !== "string"),
  ]);
};

const ENDS: Readonly<Record<string, "completed" | "cut">> = {
  end_turn: "completed",
  max_tokens: "cut",
  tool_use: "completed",
};

// The words the published Grok has for a plan that is spent: its own messages,
// and those it knows the service's by.
const LIMIT =
  /\b(?:credit|rate|spending|usage|weekly)[ -]limit\b|spending cap\b|out of credits|too many requests|insufficient_quota|(?:balance|resource|resource has been|usage)[ _-]exhausted/iu;

// Its errors are words for a person at a terminal, with the service's own
// inside. It gives what a 429 says with no status, so one in words that are
// not known here is no limit either: it says nothing of the plan.
function failureOf(error: string): PlanFailure {
  if (error.startsWith("Not signed in")) {
    return "signed-out";
  }
  const status = Number(/(?<="http_status": )\d{3}\b/u.exec(error)?.[0]);
  if (status === 401) {
    // It tried to renew the sign-in and could not just now. It says so, and
    // keeps it.
    return error.includes("Authentication is temporarily unavailable")
      ? "unavailable"
      : "signed-out";
  }
  if (status >= 400 && status < 500) {
    return status === 429 ? "limit" : "rejected";
  }
  if (error.includes("unknown model id")) {
    return "rejected";
  }
  return LIMIT.test(error) ? "limit" : "unavailable";
}

const names = (v: unknown): unknown[] => (Array.isArray(v) ? v : [undefined]);

// Reads the output a line at a time; what `line` gives ends the call.
export class GrokOutput {
  private readonly at: string;
  private readonly offered: ReadonlySet<string>;
  private started = false;
  private tokens = 0;
  private text = "";
  // The model has begun, and isn't asked again before it ends.
  answering = false;

  constructor(round: PlanRound) {
    this.at = standIn(round);
    this.offered = new Set(round.tools.map((t) => PREFIX + t.name));
  }

  line(line: string): PlanAnswer | undefined {
    const event = parseJson(line);
    if (event === null) {
      return undefined;
    }
    switch (event.type) {
      case "system": {
        return event.subtype === "init" ? this.opened(event) : undefined;
      }
      case "stream_event": {
        if (isRecord(event.event)) {
          this.answering = event.event.type !== "message_stop";
          this.streamed(event.event);
        } else {
          this.answering = false;
        }
        return undefined;
      }
      case "assistant": {
        return isRecord(event.message)
          ? this.answered(event.message)
          : undefined;
      }
      case "result": {
        const [error] = names(event.errors);
        // Ended from outside, it says so in a word that is not the service's.
        const its =
          event.subtype !== "error_max_turns" &&
          event.stop_reason !== "cancelled";
        return this.failed(
          typeof error === "string" && its ? failureOf(error) : "unavailable"
        );
      }
      default: {
        return undefined;
      }
    }
  }

  // The text so far, without the start of what stands for an at sign.
  get said(): string {
    const text = this.whole(this.text);
    const mark = text.lastIndexOf(this.at.charAt(0));
    return mark !== -1 && this.at.startsWith(text.slice(mark))
      ? text.slice(0, mark)
      : text;
  }

  private streamed(event: Record<string, unknown>): void {
    if (event.type === "message_start") {
      this.text = "";
    }
    const { delta } = event;
    if (
      this.started &&
      event.type === "content_block_delta" &&
      isRecord(delta) &&
      delta.type === "text_delta" &&
      typeof delta.text === "string"
    ) {
      this.text += delta.text;
    }
  }

  // Nothing more comes.
  ended(): PlanAnswer {
    return this.failed("unavailable");
  }

  // Before the model is asked anything: the two tools that reach ours, ours,
  // and nothing the account or the service would add. One that is not signed
  // in has none, and says so next.
  private opened(event: Record<string, unknown>): PlanAnswer | undefined {
    const own = this.offered.size === 0 ? [] : [SEARCH, USE];
    const tools = names(event.tools);
    const servers = records(event.mcp_servers).map((s) => s.name);
    this.started =
      own.every((t) => tools.includes(t)) && event.permissionMode === "dontAsk";
    const same =
      tools.every(
        (t) => typeof t === "string" && (own.includes(t) || this.offered.has(t))
      ) &&
      servers.every((s) => s === GATE && this.offered.size > 0) &&
      names(event.skills).length === 0;
    return same ? undefined : this.failed("unavailable");
  }

  private answered(message: Record<string, unknown>): PlanAnswer | undefined {
    if (!this.started) {
      return this.failed("unavailable");
    }
    const { usage } = message;
    if (isRecord(usage)) {
      this.tokens +=
        num(usage.input_tokens) +
        num(usage.cache_read_input_tokens) +
        num(usage.cache_creation_input_tokens) +
        num(usage.output_tokens);
    }
    const blocks = records(message.content);
    const calls = blocks.filter(
      (b) => b.type === "tool_use" && b.name !== SEARCH
    );
    const end = wordIn(ENDS, String(message.stop_reason));
    // Still reading how a tool is used, or an error comes next.
    if (
      end === undefined ||
      (calls.length === 0 && blocks.some((b) => b.type === "tool_use"))
    ) {
      return undefined;
    }
    return {
      calls: calls.map((b) => {
        const input = b.name === USE && isRecord(b.input) ? b.input : {};
        const name = String(input.tool_name ?? b.name);
        return {
          arguments: this.whole(JSON.stringify(input.tool_input ?? {})),
          id: String(b.id),
          name: name.startsWith(PREFIX) ? name.slice(PREFIX.length) : name,
        };
      }),
      end,
      ok: true,
      text: this.whole(
        blocks.map((b) => (b.type === "text" ? String(b.text) : "")).join("")
      ),
      ...this.spent(),
    };
  }

  // With its at signs, where the model repeated what stands for them.
  private whole(text: string): string {
    return text.replaceAll(this.at, "@");
  }

  private failed(reason: PlanFailure): PlanAnswer {
    return { ok: false, reason, ...this.spent() };
  }

  private spent(): { tokens?: number } {
    return this.tokens > 0 ? { tokens: this.tokens } : {};
  }
}

// The page its sign-in prints, whole and at xAI's own address, and the code
// the person types there.
export function grokPage(said: string): SignInPage | undefined {
  const found = /https:\/\/\S+(?=\s)/u.exec(said);
  const url = found === null ? null : URL.parse(found[0]);
  const userCode = url?.searchParams.get("user_code");
  return url !== null &&
    /(?:^|\.)(?:x\.ai|grok\.com)$/u.test(url.hostname) &&
    typeof userCode === "string" &&
    /^[A-Z0-9-]{4,20}$/u.test(userCode)
    ? { url: url.href, userCode }
    : undefined;
}
