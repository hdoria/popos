// The AI providers an installation can connect, and the models offered for
// each (docs/postgres-agents.md, docs/adr/0010). The list is code: a page
// picks from it and never sends an address or a free model name. Ids, picture
// and PDF support come from each provider's official documentation, read in
// December 2026.

import type { AiAccount, AiAccountOption } from "./ai-accounts";
import { AGENT_EFFORTS } from "./effort";
import type { AgentEffort } from "./effort";

// The ones that answer through a key saved in the installation.
export const KEY_PROVIDERS = [
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  "deepseek",
  "moonshot",
  "zai",
  "minimax",
] as const;
export type KeyProvider = (typeof KEY_PROVIDERS)[number];

export const isKeyProvider = (v: unknown): v is KeyProvider =>
  (KEY_PROVIDERS as readonly unknown[]).includes(v);

// xAI answers through a subscription alone (ai-accounts.ts).
export const AI_PROVIDERS = [...KEY_PROVIDERS, "xai"] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export const isAiProvider = (v: unknown): v is AiProvider =>
  (AI_PROVIDERS as readonly unknown[]).includes(v);

// What its provider documents for a picture, where that is less than a message
// may carry (agent-files.ts).
export interface PictureLimits {
  formats: readonly string[];
  // Each picture smaller than this, in bytes.
  below?: number;
}

export interface AiModel {
  id: string;
  name: string;
  images: boolean;
  pictures?: PictureLimits;
  pdfs: boolean;
  // Whether it thinks before it answers. Thinking counts toward the output
  // limit, so these are told how much of it and given room for it.
  thinks: boolean;
  // How much of it may be asked for, by its provider's documentation. None for
  // a model that doesn't think, or is asked not to.
  efforts: readonly AgentEffort[];
}

const model = (
  id: string,
  name: string,
  takes: "all" | "images" | "text",
  {
    thinks = true,
    efforts = thinks ? AGENT_EFFORTS : [],
    pictures,
  }: Partial<AiModel> = {}
): AiModel => ({
  efforts,
  id,
  images: takes !== "text",
  name,
  pdfs: takes === "all",
  thinks,
  ...(pictures === undefined ? {} : { pictures }),
});

// What a provider documents for a model that has no middle. Z.ai refuses any
// other word.
const NO_MIDDLE: readonly AgentEffort[] = ["low", "high"];
// Its documentation says nothing of more.
const LITTLE: readonly AgentEffort[] = ["low"];

const ZAI: PictureLimits = {
  below: 5_000_000,
  formats: ["image/jpeg", "image/png"],
};
const XAI: PictureLimits = {
  formats: ["image/jpeg", "image/png", "image/webp"],
};

export const AI_CATALOG: Record<
  AiProvider,
  { name: string; models: readonly [AiModel, ...AiModel[]] }
> = {
  anthropic: {
    models: [
      model("claude-sonnet-5-6", "Claude Sonnet 5.6", "all"),
      model("claude-opus-5-6", "Claude Opus 5.6", "all"),
      model("claude-fable-5-2", "Claude Fable 5.2", "all"),
      model("claude-haiku-5-5", "Claude Haiku 5.5", "all"),
    ],
    name: "Anthropic",
  },
  deepseek: {
    // Asked not to think: see chat-completions.ts.
    models: [
      model("deepseek-flash", "DeepSeek Flash", "images", { thinks: false }),
      model("deepseek-v4-pro", "DeepSeek V4 Pro", "text", { thinks: false }),
    ],
    name: "DeepSeek",
  },
  gemini: {
    models: [
      model("gemini-3.8-flash", "Gemini 3.8 Flash", "all"),
      model("gemini-4-carbon", "Gemini 4 Carbon", "all"),
      model("gemini-4-neon", "Gemini 4 Neon", "all"),
      model("gemini-helium", "Gemini Helium", "all"),
      model("gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite", "all"),
    ],
    name: "Google Gemini",
  },
  minimax: {
    models: [
      model("MiniMax-M4", "MiniMax M4", "images"),
      model("MiniMax-M4-Highspeed", "MiniMax M4 Highspeed", "images"),
      model("MiniMax-M3.1-Flash", "MiniMax M3.1 Flash", "images"),
    ],
    name: "MiniMax",
  },
  moonshot: {
    models: [
      model("kimi-k3.1-pro", "Kimi K3.1 Pro", "images", { efforts: NO_MIDDLE }),
      model("kimi-k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed", "images", {
        efforts: NO_MIDDLE,
      }),
      model("kimi-k3", "Kimi K3", "images", { efforts: NO_MIDDLE }),
    ],
    name: "Kimi (Moonshot AI)",
  },
  openai: {
    models: [
      model("gpt-5.4-mini", "GPT-5.4 mini", "all", { thinks: false }),
      model("gpt-6.3-astra", "GPT-6.3 Astra", "all"),
      model("gpt-6.2-sol", "GPT-6.2 Sol", "all"),
      model("gpt-6.1-terra", "GPT-6.1 Terra", "all"),
      model("gpt-6-luna", "GPT-6 Luna", "all"),
    ],
    name: "OpenAI",
  },
  openrouter: {
    models: [
      model("anthropic/claude-sonnet-5.6", "Claude Sonnet 5.6", "all"),
      model("anthropic/claude-opus-5.6", "Claude Opus 5.6", "all"),
      model("openai/gpt-6.2-sol", "GPT-6.2 Sol", "all"),
      model("google/gemini-helium", "Gemini Helium", "all"),
      model("x-ai/grok-4.7", "Grok 4.7", "all", { pictures: XAI }),
      model("mistralai/mistral-large-4-0", "Mistral Large 4", "images", {
        thinks: false,
      }),
      model("moonshotai/kimi-k3.1-pro", "Kimi K3.1 Pro", "images", {
        efforts: NO_MIDDLE,
      }),
      model("z-ai/glm-5.4", "GLM-5.4", "images", {
        efforts: NO_MIDDLE,
        pictures: ZAI,
      }),
      model("minimax/minimax-m4", "MiniMax M4", "images"),
      model("deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "images", {
        efforts: NO_MIDDLE,
      }),
    ],
    name: "OpenRouter",
  },
  xai: {
    // The ones Grok Build itself carries, in the version the server fetches
    // (releases.ts).
    models: [
      model("grok-4.6", "Grok 4.6", "images", { pictures: XAI }),
      model("grok-4.5", "Grok 4.5", "images", { pictures: XAI }),
    ],
    name: "xAI",
  },
  zai: {
    models: [
      model("glm-5.4", "GLM-5.4", "images", {
        efforts: NO_MIDDLE,
        pictures: ZAI,
      }),
      model("glm-5.3-flash", "GLM-5.3 Flash", "images", {
        efforts: NO_MIDDLE,
        pictures: ZAI,
      }),
      model("glm-5.3-flashx", "GLM-5.3 FlashX", "images", {
        efforts: LITTLE,
        pictures: ZAI,
      }),
      model("glm-5.3", "GLM-5.3", "text", { efforts: NO_MIDDLE }),
    ],
    name: "Z.ai",
  },
};

// Which provider and model answer. Unset on an agent: the installation's
// default. With an account, through that subscription (ai-accounts.ts);
// without one, through the provider's key.
export interface AiChoice {
  provider: AiProvider;
  model: string;
  account?: string;
}

export const sameChoice = (
  a: AiChoice | null | undefined,
  b: AiChoice | null | undefined
): boolean =>
  a?.provider === b?.provider &&
  a?.model === b?.model &&
  a?.account === b?.account;

// What a subscription answers with, where its program offers less than the
// provider's key: Codex has its own list and takes no PDF.
const PLAN_MODELS: Partial<
  Record<AiProvider, readonly [AiModel, ...AiModel[]]>
> = {
  openai: [
    model("gpt-6.2-sol", "GPT-6.2 Sol", "images"),
    model("gpt-6.1-terra", "GPT-6.1 Terra", "images"),
    model("gpt-6-luna", "GPT-6 Luna", "images"),
  ],
};

export const modelsOf = (
  c: Pick<AiChoice, "account" | "provider">
): readonly [AiModel, ...AiModel[]] =>
  (c.account === undefined ? undefined : PLAN_MODELS[c.provider]) ??
  AI_CATALOG[c.provider].models;

export const modelOf = (c: AiChoice): AiModel | undefined =>
  modelsOf(c).find((m) => m.id === c.model);

export type FilesRefusal = "kind" | "format" | "size";

// Why a model doesn't take these files: a kind it doesn't read, or a picture
// its provider refuses for its format or its size.
export function filesRefusal(
  takes: Pick<AiModel, "images" | "pdfs" | "pictures"> | undefined,
  files: readonly { kind: "image" | "pdf"; mime: string; size: number }[]
): FilesRefusal | undefined {
  if (takes === undefined) {
    return undefined;
  }
  if (files.some((f) => !(f.kind === "pdf" ? takes.pdfs : takes.images))) {
    return "kind";
  }
  const pictures = files.filter((f) => f.kind === "image");
  const { formats, below = Infinity } = takes.pictures ?? {};
  if (pictures.some((f) => formats?.includes(f.mime) === false)) {
    return "format";
  }
  return pictures.some((f) => f.size >= below) ? "size" : undefined;
}

// A choice on the list, or undefined. Extra fields are not a choice.
export function aiChoice(v: unknown): AiChoice | undefined {
  if (typeof v !== "object" || v === null) {
    return undefined;
  }
  const {
    account,
    model: id,
    provider,
    ...rest
  } = v as Partial<Record<keyof AiChoice, unknown>>;
  if (
    Object.keys(rest).length > 0 ||
    !isAiProvider(provider) ||
    typeof id !== "string"
  ) {
    return undefined;
  }
  if (account === undefined) {
    return isKeyProvider(provider) && modelOf({ model: id, provider })
      ? { model: id, provider }
      : undefined;
  }
  if (typeof account !== "string" || !/^[0-9a-f-]{36}$/u.test(account)) {
    return undefined;
  }
  const choice = { account, model: id, provider };
  return modelOf(choice) ? choice : undefined;
}

export const AI_KEY = { max: 512, min: 16 } as const;

// A key as a header can carry it: printable, no spaces. Undefined otherwise.
export function aiKey(v: unknown): string | undefined {
  const key = typeof v === "string" ? v.trim() : "";
  return key.length >= AI_KEY.min &&
    key.length <= AI_KEY.max &&
    /^[\u0021-\u007E]+$/u.test(key)
    ? key
    : undefined;
}

// ready: its key answers. review: a restored copy, until an administrator
// checks it. unreadable: sealed under another server key, so only a new key
// brings it back.
export type AiConnectionState = "ready" | "review" | "unreadable";

// A connected provider as the owner and administrators read it. `server`: the
// key comes from the server's own settings and is not changed here.
export interface AiConnection {
  provider: KeyProvider;
  source: "settings" | "server";
  state: AiConnectionState;
  // The key's last characters, for a key saved here.
  last4?: string;
  checkedAt?: number;
  // Active agents that chose this provider themselves.
  agents: number;
}

export interface AiSettings {
  connections: AiConnection[];
  accounts: AiAccount[];
  // Null: the server's own settings, when it has them.
  default: AiChoice | null;
  // The model the server's own settings name, when they name an AI service.
  serverModel?: string;
}

// What whoever manages agents picks from. Nothing of the keys.
export interface AiOptions {
  providers: KeyProvider[];
  accounts: AiAccountOption[];
  // What an agent with no choice of its own uses now; null when nothing does.
  default: AiChoice | null;
}
