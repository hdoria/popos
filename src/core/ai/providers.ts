// The providers an installation can connect: which module answers for each,
// and how a key is checked. Every address is fixed here or in those modules:
// nothing a page sends picks one.
import { isKeyProvider, modelOf } from "../../shared/ai-providers";
import type { AiChoice, AiModel, KeyProvider } from "../../shared/ai-providers";
import { responsesService } from "../postgres/openai-responses";
import { anthropicHeaders, anthropicService } from "./anthropic";
import { chatService } from "./chat-completions";
import type { ChatProvider } from "./chat-completions";
import { geminiHeaders, geminiService } from "./gemini";
import { isRecord } from "./service";
import type { AgentService, Probe, Transport } from "./service";

type Make = (key: string, model: AiModel, transport: Transport) => AgentService;

const chat =
  (provider: ChatProvider): Make =>
  (key, model, transport) =>
    chatService(provider, key, model, transport);

const SERVICES: Record<KeyProvider, Make> = {
  anthropic: anthropicService,
  deepseek: chat("deepseek"),
  gemini: geminiService,
  minimax: chat("minimax"),
  moonshot: chat("moonshot"),
  openai: (key, model, transport) =>
    responsesService(
      {
        key,
        model: model.id,
        ...(model.thinks ? { efforts: model.efforts } : {}),
      },
      transport
    ),
  openrouter: chat("openrouter"),
  zai: chat("zai"),
};

// The service a choice names, with this key; undefined for a model no longer
// on the list, or a provider that takes no key.
export function serviceFor(
  choice: AiChoice,
  key: string,
  transport: Transport
): AgentService | undefined {
  const { provider } = choice;
  const model = modelOf(choice);
  return model && isKeyProvider(provider)
    ? SERVICES[provider](key, model, transport)
    : undefined;
}

const bearer = (key: string): Record<string, string> => ({
  authorization: `Bearer ${key}`,
});

// outdated: the provider no longer takes the request that checks a key, which
// says nothing of the key.
export type KeyCheck = "ok" | "refused" | "unreachable" | "outdated";

interface Check {
  url: string;
  headers: (key: string) => Record<string, string>;
  body?: unknown;
  // It also answers a bad key with 400.
  refuses400?: true;
  // What it says of the key inside a 200.
  inside?: (body: unknown) => KeyCheck;
}

// MiniMax: not authorized, and invalid API key.
const MINIMAX_REFUSED = new Set([1004, 2049]);

const insideMiniMax = (body: unknown): KeyCheck => {
  const base = isRecord(body) ? body.base_resp : undefined;
  const code = Number(isRecord(base) ? (base.status_code ?? 0) : 0);
  if (code === 0) {
    return "ok";
  }
  return MINIMAX_REFUSED.has(code) ? "refused" : "unreachable";
};

// A request each provider documents that needs the key and generates nothing.
const CHECKS: Record<KeyProvider, Check> = {
  anthropic: {
    headers: anthropicHeaders,
    url: "https://api.anthropic.com/v1/models",
  },
  deepseek: { headers: bearer, url: "https://api.deepseek.com/models" },
  gemini: {
    headers: geminiHeaders,
    refuses400: true,
    url: "https://generativelanguage.googleapis.com/v1beta/models",
  },
  minimax: {
    headers: bearer,
    inside: insideMiniMax,
    url: "https://api.minimax.io/v1/models",
  },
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

const OUTDATED = new Set([400, 404, 405, 410, 422]);

// Whether the provider takes this key. Its body is read only where it may say
// what the status doesn't.
export async function checkKey(
  provider: KeyProvider,
  key: string,
  signal: AbortSignal,
  probe: Probe
): Promise<KeyCheck> {
  const { url, headers, body, refuses400, inside } = CHECKS[provider];
  try {
    const answer = await probe(url, {
      headers: {
        ...headers(key),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      method: body === undefined ? "GET" : "POST",
      signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const { status } = answer;
    const taken = status >= 200 && status < 300;
    if (taken && inside !== undefined) {
      return inside(await answer.json());
    }
    await answer.drop?.();
    if (taken) {
      return "ok";
    }
    if (status === 401 || status === 403 || (status === 400 && refuses400)) {
      return "refused";
    }
    return OUTDATED.has(status) ? "outdated" : "unreachable";
  } catch {
    return "unreachable";
  }
}
