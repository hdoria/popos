// How a call goes to Claude Code and what its output says (docs/adr/0012). The
// flags and the usage windows are the ones the desktop's engine uses
// (claude.ts), except that what the model is told goes in a file. Its output is
// read as it comes, and the first whole answer of the model ends the call.
import { writeFile } from "node:fs/promises";
import path from "node:path";

import type { Quota } from "../../shared/types";
import { isRecord, wordIn } from "../ai/service";
import { claudeArgs, GATEWAY_ENV, quotaOf } from "./claude";
import { num, parseJson } from "./cli";
import { SYSTEM_PATH } from "./confined";
import { planNamed } from "./plan-program";
import type { SignedIn } from "./plan-program";
import { roundParts, systemOf } from "./plan-round";
import type { PlanAnswer, PlanFailure, PlanRound } from "./plan-round";

const GATE = "popos";
const PREFIX = `mcp__${GATE}__`;

// What the model is told, in the folder of the call, which goes with it. In the
// arguments, whoever can list the machine's processes would read the agent's
// instructions and the name of who asks.
export async function systemFile(
  round: PlanRound,
  home: string
): Promise<string> {
  const file = path.join(home, "system.txt");
  await writeFile(file, systemOf(round), { flag: "wx", mode: 0o600 });
  return file;
}

export const roundArgs = (round: PlanRound, system: string): string[] => [
  ...claudeArgs(
    {
      blocks: ["."],
      effort: round.effort,
      mcpUrl: "set",
      model: round.model,
      system: { file: system },
    },
    undefined,
    { name: GATE, search: false }
  ),
  "--disable-slash-commands",
];

// All it is started with: nothing of the server's own environment. Without
// CLAUDE_CODE_DISABLE_ATTACHMENTS, an @path in what a person wrote puts that
// file in the request, with every tool turned off.
export const claudeEnvironment = (o: {
  account: string;
  home: string;
}): Record<string, string> => ({
  BROWSER: "/bin/false",
  CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  // What the server's machine runs.
  CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_MAX_RETRIES: "0",
  CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1",
  CLAUDE_CONFIG_DIR: o.account,
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_UPDATES: "1",
  // The person's own connectors on claude.ai.
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  ENABLE_TOOL_SEARCH: "false",
  HOME: o.home,
  LANG: "C.UTF-8",
  PATH: SYSTEM_PATH,
  TMPDIR: o.home,
});

// Nothing listens there.
const NOWHERE = "http://127.0.0.1:9";

// To sign in and out. Claude Code asks for a workspace's settings only at
// Anthropic's usual address, which neither needs: with another it never asks,
// and what it sends to end a sign-in goes to Anthropic alone.
export const accountEnvironment = (o: {
  account: string;
  home: string;
}): Record<string, string> => ({
  ...claudeEnvironment(o),
  ANTHROPIC_BASE_URL: NOWHERE,
});

// To read what the folder has. It would ask Anthropic for the account's profile,
// and renew the sign-in: here it reaches nobody.
export const offlineEnvironment = (o: {
  account: string;
  home: string;
}): Record<string, string> => ({
  ...accountEnvironment(o),
  HTTPS_PROXY: NOWHERE,
  HTTP_PROXY: NOWHERE,
  https_proxy: NOWHERE,
  http_proxy: NOWHERE,
});

export const roundEnvironment = (
  round: PlanRound,
  o: { account: string; home: string; tools: string }
): Record<string, string> => ({
  ...claudeEnvironment(o),
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(round.maxOutputTokens),
  [GATEWAY_ENV]: o.tools,
});

export function roundInput(round: PlanRound): string {
  const content = roundParts<Record<string, unknown>>(round, {
    file: (f) => ({
      source: {
        data: f.data.toString("base64"),
        media_type: f.mime,
        type: "base64",
      },
      type: f.kind === "pdf" ? "document" : "image",
    }),
    text: (text) => ({ text, type: "text" }),
  });
  return `${JSON.stringify({ message: { content, role: "user" }, type: "user" })}\n`;
}

const FAILURES: Readonly<Record<string, PlanFailure>> = {
  authentication_failed: "signed-out",
  billing_error: "rejected",
  invalid_request: "rejected",
  model_not_found: "rejected",
  oauth_org_not_allowed: "rejected",
  rate_limit: "limit",
};

const ENDS: Readonly<Record<string, "completed" | "cut" | "refused">> = {
  end_turn: "completed",
  max_tokens: "cut",
  model_context_window_exceeded: "cut",
  refusal: "refused",
  stop_sequence: "completed",
  tool_use: "completed",
};

interface Block {
  id: string;
  name: string;
  json: string;
}

// Reads the output a line at a time; what `line` gives ends the call. The
// plan's usage comes right after an answer, so a whole one is `held` for it.
export class ClaudeOutput {
  private readonly offered: ReadonlySet<string>;
  private readonly blocks = new Map<unknown, Block>();
  private text = "";
  private stop = "";
  private input = 0;
  private output = 0;
  private started = false;
  private failure: PlanFailure | undefined;
  private until: number | undefined;
  private usage: Quota | undefined;
  private whole = false;
  // The model has begun, and wasn't asked again since.
  answering = false;

  constructor(tools: readonly { name: string }[]) {
    this.offered = new Set(tools.map((t) => t.name));
  }

  line(line: string): PlanAnswer | undefined {
    const event = parseJson(line);
    if (event === null) {
      return undefined;
    }
    switch (event.type) {
      case "system": {
        if (event.subtype === "api_retry") {
          this.answering = false;
        }
        return event.subtype === "init" ? this.opened(event) : undefined;
      }
      case "stream_event": {
        this.answering = true;
        return isRecord(event.event) ? this.streamed(event.event) : undefined;
      }
      case "assistant": {
        if (typeof event.error === "string") {
          this.failure = wordIn(FAILURES, event.error) ?? "unavailable";
        }
        return undefined;
      }
      case "rate_limit_event": {
        this.limits(event);
        return this.held;
      }
      case "result": {
        return this.ended();
      }
      default: {
        return undefined;
      }
    }
  }

  // The text so far.
  get said(): string {
    return this.text;
  }

  get held(): PlanAnswer | undefined {
    return this.whole ? this.answered() : undefined;
  }

  // Nothing more comes.
  ended(): PlanAnswer {
    return this.held ?? this.failed(this.failure ?? "unavailable");
  }

  // Before the model is asked anything: exactly the tools of this call, no
  // more and no fewer. Anything else is not the call the server allowed.
  private opened(event: Record<string, unknown>): PlanAnswer | undefined {
    const tools = Array.isArray(event.tools) ? event.tools : [undefined];
    const same =
      tools.length === this.offered.size &&
      tools.every(
        (t) =>
          typeof t === "string" &&
          t.startsWith(PREFIX) &&
          this.offered.has(t.slice(PREFIX.length))
      );
    this.started = same;
    return same ? undefined : this.failed("unavailable");
  }

  private streamed(event: Record<string, unknown>): PlanAnswer | undefined {
    if (this.whole) {
      return this.held;
    }
    if (!this.started) {
      return this.failed("unavailable");
    }
    switch (event.type) {
      case "message_start": {
        // Asked again half way, it writes the answer anew.
        this.text = "";
        this.blocks.clear();
        const { message } = event;
        const usage = isRecord(message) ? message.usage : undefined;
        if (isRecord(usage)) {
          this.input =
            num(usage.input_tokens) +
            num(usage.cache_read_input_tokens) +
            num(usage.cache_creation_input_tokens);
        }
        return undefined;
      }
      case "content_block_start": {
        const block = event.content_block;
        if (isRecord(block) && block.type === "tool_use") {
          this.blocks.set(event.index, {
            id: String(block.id),
            json: "",
            name: String(block.name),
          });
        }
        return undefined;
      }
      case "content_block_delta": {
        this.delta(event);
        return undefined;
      }
      case "message_delta": {
        const { delta, usage } = event;
        this.stop = isRecord(delta) ? String(delta.stop_reason) : "";
        this.output = isRecord(usage) ? num(usage.output_tokens) : 0;
        return undefined;
      }
      case "message_stop": {
        this.whole = true;
        // Cut short, the program would ask for the rest on its own.
        return this.stop === "max_tokens" ? this.held : undefined;
      }
      default: {
        return undefined;
      }
    }
  }

  private delta(event: Record<string, unknown>): void {
    const { delta } = event;
    if (!isRecord(delta)) {
      return;
    }
    if (delta.type === "text_delta" && typeof delta.text === "string") {
      this.text += delta.text;
    }
    const block = this.blocks.get(event.index);
    if (block !== undefined && typeof delta.partial_json === "string") {
      block.json += delta.partial_json;
    }
  }

  private answered(): PlanAnswer {
    const end = wordIn(ENDS, this.stop);
    if (end === undefined) {
      return this.failed("unavailable");
    }
    return {
      calls: [...this.blocks.values()].map((b) => ({
        arguments: b.json === "" ? "{}" : b.json,
        id: b.id,
        name: b.name.startsWith(PREFIX) ? b.name.slice(PREFIX.length) : b.name,
      })),
      end,
      ok: true,
      text: this.text,
      ...this.spent(),
    };
  }

  private failed(reason: PlanFailure): PlanAnswer {
    return {
      ok: false,
      reason,
      ...(reason === "limit" && this.until !== undefined
        ? { until: this.until }
        : {}),
      ...this.spent(),
    };
  }

  private spent(): { tokens?: number; usage?: Quota } {
    const tokens = this.input + this.output;
    return {
      ...(tokens > 0 ? { tokens } : {}),
      ...(this.usage === undefined ? {} : { usage: this.usage }),
    };
  }

  private limits(event: Record<string, unknown>): void {
    this.usage = quotaOf(event) ?? this.usage;
    const info = event.rate_limit_info;
    if (isRecord(info) && info.status === "rejected") {
      const at = num(info.resetsAt) * 1000;
      this.until = at > 0 ? at : undefined;
    }
  }
}

// Signed in with a subscription, and to which plan. Whose it is stays out of
// the database and the page. The program itself tells the model (plan-round.ts).
export type ClaudeAccount = SignedIn | "nobody";

// What `claude auth status` says of the folder it was given. Undefined when that
// tells nothing, or it is signed in some other way.
export function accountOf(json: string): ClaudeAccount | undefined {
  let status: unknown;
  try {
    status = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!isRecord(status)) {
    return undefined;
  }
  if (status.loggedIn === false) {
    return "nobody";
  }
  return status.loggedIn === true && status.authMethod === "claude.ai"
    ? planNamed(status.subscriptionType)
    : undefined;
}

// The page its sign-in prints, whole and at Anthropic's own address.
export function signInPage(output: string): string | undefined {
  const found = /https:\/\/\S+(?=\s)/u.exec(output);
  const url = found === null ? null : URL.parse(found[0]);
  return url !== null &&
    /(?:^|\.)(?:claude\.(?:ai|com)|anthropic\.com)$/u.test(url.hostname)
    ? url.href
    : undefined;
}
