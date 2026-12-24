// How a call goes to Codex's app-server and what it says back (docs/adr/0012).
// The flags are the desktop engine's (codex.ts), and tighter. What the model
// itself answered is read, and the first whole answer ends the call: Codex
// would go on and run what the model asked for.
import path from "node:path";

import type { Quota } from "../../shared/types";
import { isRecord, records, severalAtOnce, wordIn } from "../ai/service";
import { num } from "./cli";
import { codexAppArgs, codexQuota } from "./codex";
import { SYSTEM_PATH } from "./confined";
import { planNamed } from "./plan-program";
import type { SignedIn, SignInPage } from "./plan-program";
import { roundParts, systemOf } from "./plan-round";
import type { PlanAnswer, PlanFailure, PlanRound } from "./plan-round";

type Message = Record<string, unknown>;

const SETTINGS: Readonly<Record<string, string | boolean>> = {
  "analytics.enabled": false,
  check_for_update_on_startup: false,
  cli_auth_credentials_store: "file",
  "feedback.enabled": false,
  // The server's date and time zone, which the model is not told.
  include_environment_context: false,
  "otel.metrics_exporter": "none",
  "tools.experimental_request_user_input.enabled": false,
  "tools.update_plan.enabled": false,
  web_search: "disabled",
};

const flags = (settings: Readonly<Record<string, string | boolean>>) =>
  Object.entries(settings).flatMap(([key, value]) => [
    "-c",
    `${key}=${JSON.stringify(value)}`,
  ]);

export const CATALOG = "models.json";
export const AUTHORITIES = "authorities.pem";

// What it writes beside the sign-in goes with the call: its folder keeps no
// word of any conversation. A setting it doesn't know, as one a new version
// renamed, ends it before anything is asked.
export const codexArgs = (home: string): string[] =>
  codexAppArgs([
    "--strict-config",
    ...flags({ ...SETTINGS, log_dir: home, sqlite_home: home }),
  ]);

export const roundArgs = (home: string): string[] => [
  ...codexArgs(home),
  ...flags({ model_catalog_json: path.join(home, CATALOG) }),
];

export const SIGN_OUT = ["logout", ...flags(SETTINGS)];

// The names it asks: for the sign-in, and for the model. Some workspaces have
// OpenAI answer at a name of theirs under chatgpt.com.
export const ITS_NAMES = ["auth.openai.com", "chatgpt.com", "*.chatgpt.com"];

// All it is started with: nothing of the server's own environment. The image
// has no certificate authorities of the system's, so it is given Node's. `out`:
// its way to its names, and to no other (outlet.ts).
export const codexEnvironment = (o: {
  account: string;
  home: string;
  out: string;
}): Record<string, string> => ({
  ALL_PROXY: o.out,
  CODEX_CA_CERTIFICATE: path.join(o.home, AUTHORITIES),
  CODEX_HOME: o.account,
  HOME: o.home,
  HTTPS_PROXY: o.out,
  HTTP_PROXY: o.out,
  LANG: "C.UTF-8",
  PATH: SYSTEM_PATH,
  TMPDIR: o.home,
});

// The model as this call may use it, in place of what Codex knows of it: no
// shell, no code of its own, no other agents.
export const catalog = ({
  effort,
  model,
  tools,
}: Pick<PlanRound, "effort" | "model" | "tools">): string =>
  JSON.stringify({
    models: [
      {
        base_instructions: "",
        context_window: 272_000,
        default_reasoning_level: effort,
        display_name: model,
        experimental_supported_tools: [],
        input_modalities: ["text", "image"],
        priority: 1,
        shell_type: "disabled",
        slug: model,
        support_verbosity: false,
        supported_in_api: true,
        supported_reasoning_levels: [{ description: "", effort }],
        supports_parallel_tool_calls: severalAtOnce(tools),
        truncation_policy: { limit: 10_000, mode: "tokens" },
        use_responses_lite: true,
        visibility: "list",
      },
    ],
  });

// Without this it repeats all it was given once more, pictures too. As a
// message starts it says what kind it is, which its words don't.
export const HELLO = {
  capabilities: {
    experimentalApi: true,
    optOutNotificationMethods: ["item/completed"],
  },
  clientInfo: { name: "popos", title: "PopOS", version: "1" },
};

export const threadOf = (round: PlanRound, home: string): Message => ({
  approvalPolicy: "never",
  baseInstructions: systemOf(round),
  config: { model_reasoning_effort: round.effort },
  cwd: home,
  dynamicTools: round.tools.map((t) => ({
    description: t.description,
    inputSchema: t.parameters,
    name: t.name,
    type: "function",
  })),
  environments: [],
  ephemeral: true,
  experimentalRawEvents: true,
  model: round.model,
  sandbox: "read-only",
});

export const inputOf = (round: PlanRound): Message[] =>
  roundParts<Message>(round, {
    file: (f) => ({
      type: "image",
      url: `data:${f.mime};base64,${f.data.toString("base64")}`,
    }),
    text: (text) => ({ text, type: "text" }),
  });

const FAILURES: Readonly<Record<string, PlanFailure>> = {
  badRequest: "rejected",
  contextWindowExceeded: "rejected",
  modelNotFound: "rejected",
  unauthorized: "signed-out",
  usageLimitExceeded: "limit",
};
const REFUSED = new Set([
  "bioPolicy",
  "cyberPolicy",
  "invalidPrompt",
  "misalignmentPolicyViolation",
]);

const httpStatus = (info: unknown): unknown =>
  isRecord(info)
    ? Object.values(info)
        .filter(isRecord)
        .map((v) => v.httpStatusCode)[0]
    : undefined;

// The names of the tools the model was given, in Codex's own space for ours.
const toolNames = (item: Message): unknown[] =>
  records(item.tools).flatMap((t) =>
    t.type === "namespace" && t.name === "functions"
      ? records(t.tools).map((f) => (f.type === "function" ? f.name : null))
      : [null]
  );

const WINDOWS = { fiveHour: 300, sevenDay: 10_080 } as const;

// What it says of an answer as it comes, before any part of it is whole.
const BEGUN = /^item\/(?:agentMessage|reasoning)\//u;

// Reads what the app-server says once the call is asked; what `message` gives
// ends it.
export class CodexOutput {
  private readonly offered: ReadonlySet<string>;
  private readonly calls: { id: string; name: string; arguments: string }[] =
    [];
  private text = "";
  // The message in hand, before it is whole. What it says while it works is not
  // the answer.
  private written = { aside: false, item: "", text: "" };
  private tokens = 0;
  private given: boolean;
  private whole = false;
  private usage: Quota | undefined;
  private until: number | undefined;
  // The model has begun, and wasn't asked again since.
  answering = false;

  constructor(tools: readonly { name: string }[]) {
    this.offered = new Set(tools.map((t) => t.name));
    // With none to give, it says nothing of tools.
    this.given = tools.length === 0;
  }

  message(message: Message): PlanAnswer | undefined {
    const params = isRecord(message.params) ? message.params : {};
    if (BEGUN.test(String(message.method))) {
      this.answering = true;
    }
    switch (message.method) {
      case "item/started": {
        this.starts(params.item);
        return undefined;
      }
      case "item/agentMessage/delta": {
        this.writes(params);
        return undefined;
      }
      case "rawResponseItem/completed": {
        return isRecord(params.item) ? this.item(params.item) : undefined;
      }
      case "rawResponse/completed": {
        const { usage } = params;
        this.tokens = isRecord(usage)
          ? num(usage.inputTokens) + num(usage.outputTokens)
          : 0;
        this.whole = true;
        // With a tool asked for, it says the plan's usage only once it has run.
        return this.calls.length > 0 ? this.held : undefined;
      }
      case "account/rateLimits/updated": {
        this.limits(params);
        return this.held;
      }
      case "error": {
        if (params.willRetry === true && !this.whole) {
          // It asks the model again, from the start.
          this.answering = false;
          this.text = "";
          this.written = { aside: false, item: "", text: "" };
          this.calls.length = 0;
          return undefined;
        }
        return this.held ?? this.error(params.error);
      }
      case "turn/completed": {
        return this.ended();
      }
      default: {
        // An error in place of an answer to what it was asked.
        return message.error === undefined ? undefined : this.ended();
      }
    }
  }

  // The text so far.
  get said(): string {
    return this.text + this.written.text;
  }

  get held(): PlanAnswer | undefined {
    return this.whole
      ? {
          calls: this.calls,
          end: "completed",
          ok: true,
          text: this.text,
          ...this.spent(),
        }
      : undefined;
  }

  // Nothing more comes.
  ended(): PlanAnswer {
    return this.held ?? this.failed("unavailable");
  }

  private starts(item: unknown): void {
    if (isRecord(item) && item.type === "agentMessage") {
      const aside = item.phase === "commentary";
      this.written = { aside, item: String(item.id), text: "" };
    }
  }

  private writes({ delta, itemId }: Message): void {
    const { aside, item } = this.written;
    const answers = this.given && !this.whole && !aside;
    if (answers && item === itemId && typeof delta === "string") {
      this.written.text += delta;
    }
  }

  private item(item: Message): PlanAnswer | undefined {
    if (this.whole) {
      return this.held;
    }
    switch (item.type) {
      // Before the model is asked anything: exactly the tools of this call, no
      // more and no fewer. Anything else is not the call the server allowed.
      case "additional_tools": {
        const names = toolNames(item);
        this.given =
          names.length === this.offered.size &&
          names.every((n) => typeof n === "string" && this.offered.has(n));
        return this.given ? undefined : this.failed("unavailable");
      }
      case "reasoning": {
        this.answering = true;
        return undefined;
      }
      case "message": {
        return item.role === "assistant" ? this.spoke(item) : undefined;
      }
      case "function_call": {
        this.answering = true;
        if (!this.given) {
          return this.failed("unavailable");
        }
        this.calls.push({
          arguments: String(item.arguments),
          id: String(item.call_id),
          name: String(item.name),
        });
        return undefined;
      }
      default: {
        // A tool of Codex's own, which it was not given.
        return this.failed("unavailable");
      }
    }
  }

  private spoke(item: Message): PlanAnswer | undefined {
    this.answering = true;
    if (!this.given) {
      return this.failed("unavailable");
    }
    this.written = { aside: false, item: "", text: "" };
    // What it says while it works is not the message.
    if (item.phase !== "commentary") {
      this.text += records(item.content)
        .map((c) => (typeof c.text === "string" ? c.text : ""))
        .join("");
    }
    return undefined;
  }

  private error(error: unknown): PlanAnswer {
    const info = isRecord(error) ? error.codexErrorInfo : undefined;
    if (typeof info === "string" && REFUSED.has(info)) {
      return { calls: [], end: "refused", ok: true, text: "", ...this.spent() };
    }
    return this.failed(
      httpStatus(info) === 401
        ? "signed-out"
        : (wordIn(FAILURES, info) ?? "unavailable")
    );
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
    return {
      ...(this.tokens > 0 ? { tokens: this.tokens } : {}),
      ...(this.usage === undefined ? {} : { usage: this.usage }),
    };
  }

  private limits(params: Message): void {
    const quota = codexQuota(params);
    if (quota === undefined) {
      return;
    }
    const windowOf = (minutes: number) => {
      const found = quota.windows.find((w) => w.minutes === minutes);
      return (
        found && { resetsAt: found.resetsAt, utilization: found.utilization }
      );
    };
    const fiveHour = windowOf(WINDOWS.fiveHour);
    const sevenDay = windowOf(WINDOWS.sevenDay);
    this.usage = {
      at: quota.at,
      ...(fiveHour === undefined ? {} : { fiveHour }),
      ...(sevenDay === undefined ? {} : { sevenDay }),
    };
    const full = quota.windows.filter(
      (w) => w.utilization >= 1 && w.resetsAt > 0
    );
    this.until =
      full.length === 0 ? undefined : Math.max(...full.map((w) => w.resetsAt));
  }
}

// Whether the folder it was given is signed in to a subscription, by what it
// answers without asking OpenAI. Undefined when it did not say.
export const AUTH_STATUS = { includeToken: false, refreshToken: false };
export const hasPlan = (status: unknown): boolean | undefined =>
  isRecord(status) && status.authMethod !== undefined
    ? status.authMethod === "chatgpt"
    : undefined;

// The options it is started with.
const isGiven = (layer: unknown): boolean =>
  isRecord(layer) && isRecord(layer.name) && layer.name.type === "sessionFlags";
const isEmpty = (layer: unknown): boolean =>
  isRecord(layer) &&
  isRecord(layer.config) &&
  Object.keys(layer.config).length === 0;

// How it runs is set by the options above, and by nobody else. Some workspaces
// send their own, which count for more than those: commands to run, addresses
// to report to, instructions. Asked for everything that set anything here, it
// says whether someone else did. Undefined when it did not say, as when those
// options are not in what it says.
export const CONFIG_READ = { includeLayers: true };
export function isManaged(
  config: unknown,
  required: unknown
): boolean | undefined {
  if (
    !isRecord(config) ||
    !Array.isArray(config.layers) ||
    !isRecord(required) ||
    required.requirements === undefined
  ) {
    return undefined;
  }
  const layers: unknown[] = config.layers;
  if (
    required.requirements !== null ||
    !layers.every((layer) => isGiven(layer) || isEmpty(layer))
  ) {
    return true;
  }
  return layers.some(isGiven) ? false : undefined;
}

// The plan, of what `account/read` says. Whose it is stays out.
export function codexPlan(result: unknown): SignedIn {
  const account = isRecord(result) ? result.account : undefined;
  return planNamed(isRecord(account) ? account.planType : undefined);
}

// The page and the code to type there, at OpenAI's own address.
export function codexPage(result: unknown): SignInPage | undefined {
  if (!isRecord(result)) {
    return undefined;
  }
  const { userCode, verificationUrl } = result;
  const url = URL.parse(String(verificationUrl));
  return url?.protocol === "https:" &&
    /(?:^|\.)(?:openai|chatgpt)\.com$/u.test(url.hostname) &&
    typeof userCode === "string" &&
    /^[A-Z0-9-]{4,20}$/u.test(userCode)
    ? { url: url.href, userCode }
    : undefined;
}
