// The providers an installation can connect: which module answers for each,
// and how a key is checked. Every address is fixed here or in those modules:
// nothing a page sends picks one.
import { modelOf } from "../../shared/ai-providers";
import type { AiChoice, AiModel, AiProvider } from "../../shared/ai-providers";
import { responsesService } from "../postgres/openai-responses";
import { anthropicHeaders, anthropicService } from "./anthropic";
import { chatService } from "./chat-completions";
import type { ChatProvider } from "./chat-completions";
import { geminiHeaders, geminiService } from "./gemini";
import type { AgentService, Probe, Transport } from "./service";

type Make = (key: string, model: AiModel, transport: Transport) => AgentService;

const chat =
  (provider: ChatProvider): Make =>
  (key, model, transport) =>
    chatService(provider, key, model, transport);

const SERVICES: Record<AiProvider, Make> = {
  anthropic: anthropicService,
  deepseek: chat("deepseek"),
  gemini: geminiService,
  minimax: chat("minimax"),
  moonshot: chat("moonshot"),
  openai: (key, model, transport) =>
    responsesService({ key, model: model.id, thinks: model.thinks }, transport),
  openrouter: chat("openrouter"),
  zai: chat("zai"),
};

// The service a choice names, with this key; undefined for a model no longer
// on the list.
export function serviceFor(
  choice: AiChoice,
  key: string,
  transport: Transport
): AgentService | undefined {
  const model = modelOf(choice);
  return model && SERVICES[choice.provider](key, model, transport);
}

const bearer = (key: string): Record<string, string> => ({
  authorization: `Bearer ${key}`,
});

interface Check {
  url: string;
  headers: (key: string) => Record<string, string>;
  body?: unknown;
}

// A request each provider documents that needs the key and generates nothing.
const CHECKS: Record<AiProvider, Check> = {
  anthropic: {
    headers: anthropicHeaders,
    url: "https://api.anthropic.com/v1/models",
  },
  deepseek: { headers: bearer, url: "https://api.deepseek.com/models" },
  gemini: {
    headers: geminiHeaders,
    url: "https://generativelanguage.googleapis.com/v1beta/models",
  },
  minimax: { headers: bearer, url: "https://api.minimax.io/v1/models" },
  moonshot: { headers: bearer, url: "https://api.moonshot.ai/v1/models" },
  openai: { headers: bearer, url: "https://api.openai.com/v1/models" },
  // Its list of models is public and proves nothing about a key.
  openrouter: { headers: bearer, url: "https://openrouter.ai/api/v1/key" },
  // It documents no list of models. Counting one word's tokens needs the key.
  zai: {
    body: {
      messages: [{ content: "ok", role: "user" }],
      model: "glm-4.6",
    },
    headers: bearer,
    url: "https://api.z.ai/api/paas/v4/tokenizer",
  },
};

export type KeyCheck = "ok" | "refused" | "unreachable";

// Google answers a bad key with 400.
const REFUSED = new Set([400, 401, 403]);

// Whether the provider takes this key. Only its status is read.
export async function checkKey(
  provider: AiProvider,
  key: string,
  signal: AbortSignal,
  probe: Probe
): Promise<KeyCheck> {
  const { url, headers, body } = CHECKS[provider];
  let status: number;
  try {
    ({ status } = await probe(url, {
      headers: {
        ...headers(key),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      method: body === undefined ? "GET" : "POST",
      signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
  } catch {
    return "unreachable";
  }
  if (status >= 200 && status < 300) {
    return "ok";
  }
  return REFUSED.has(status) ? "refused" : "unreachable";
}
