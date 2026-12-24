// How much an agent's model thinks (src/shared/effort.ts), and what each
// provider is told of it. Nothing here reaches a provider or uses a real key.
import { describe, expect, it } from "vitest";

import { serviceFor } from "../src/core/ai/providers";
import type { Transport } from "../src/core/ai/service";
import { AI_CATALOG, KEY_PROVIDERS } from "../src/shared/ai-providers";
import type { AiProvider, KeyProvider } from "../src/shared/ai-providers";
import { effortWith } from "../src/shared/effort";
import type { AgentEffort } from "../src/shared/effort";
import { says } from "./helpers/provider-answers";

// The body of what goes to a provider for one answer of up to 500 tokens.
const sentFor = async (
  provider: KeyProvider,
  model: string,
  effort?: AgentEffort
): Promise<unknown> => {
  const sent: unknown[] = [];
  const transport: Transport = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return await Promise.resolve(says(provider, { text: "Hi" }));
  };
  const service = serviceFor({ model, provider }, "opens-nothing", transport);
  await service?.reply(
    {
      input: [{ role: "user", text: "Hello" }],
      instructions: "Be brief.",
      maxOutputTokens: 500,
      ...(effort === undefined ? {} : { effort }),
    },
    AbortSignal.timeout(5000)
  );
  return sent[0];
};

// Its first model on the list that takes the most efforts.
const thinker = (provider: KeyProvider): string => {
  const { models } = AI_CATALOG[provider];
  const most = Math.max(...models.map((m) => m.efforts.length));
  return models.find((m) => m.efforts.length === most)?.id ?? "";
};

// Written out from each provider's documentation, December 2026.
const DOCUMENTED: Record<
  KeyProvider,
  (effort: AgentEffort, limit: number) => Record<string, unknown>
> = {
  anthropic: (effort, limit) => ({
    max_tokens: limit,
    output_config: { effort },
  }),
  deepseek: () => ({ max_tokens: 500, thinking: { type: "disabled" } }),
  gemini: (effort, limit) => ({
    generation_config: { max_output_tokens: limit, thinking_level: effort },
  }),
  minimax: (effort, limit) => ({
    max_completion_tokens: limit,
    reasoning_effort: effort,
  }),
  moonshot: (effort, limit) => ({
    max_completion_tokens: limit,
    reasoning_effort: effort,
  }),
  openai: (effort, limit) => ({
    max_output_tokens: limit,
    reasoning: { effort },
  }),
  openrouter: (effort, limit) => ({ max_tokens: limit, reasoning: { effort } }),
  zai: (effort, limit) => ({ max_tokens: limit, reasoning_effort: effort }),
};

const offered = (provider: AiProvider): Record<string, string> =>
  Object.fromEntries(
    AI_CATALOG[provider].models.map((m) => [m.id, m.efforts.join(" ")])
  );

describe("how much an agent thinks", () => {
  it("is the most its model takes, never more than was asked", () => {
    const all = ["low", "medium", "high"] as const;
    for (const effort of all) {
      expect(effortWith(all, effort)).toBe(effort);
    }
    expect(effortWith(["low", "high"], "medium")).toBe("low");
    expect(effortWith(["low", "high"], "high")).toBe("high");
    expect(effortWith(["low"], "high")).toBe("low");
    expect(effortWith([], "high")).toBe("low");
    expect(effortWith(undefined, "high")).toBe("low");
    expect(effortWith(all, undefined)).toBe("low");
  });

  it.each(KEY_PROVIDERS)(
    "goes to %s in its own words, with room for it",
    async (provider) => {
      const id = thinker(provider);
      const told = DOCUMENTED[provider];
      await expect(sentFor(provider, id)).resolves.toMatchObject(
        told("low", 4596)
      );
      await expect(sentFor(provider, id, "low")).resolves.toMatchObject(
        told("low", 4596)
      );
      await expect(sentFor(provider, id, "high")).resolves.toMatchObject(
        told("high", 25_076)
      );
    }
  );

  it.each(["anthropic", "gemini", "minimax", "openai"] as const)(
    "goes to %s in the middle too",
    async (provider) => {
      const id = thinker(provider);
      await expect(sentFor(provider, id, "medium")).resolves.toMatchObject(
        DOCUMENTED[provider]("medium", 10_740)
      );
    }
  );

  it("is offered only as each provider documents it", () => {
    expect(offered("zai")).toStrictEqual({
      "glm-5.3": "low high",
      "glm-5.3-flash": "low high",
      "glm-5.3-flashx": "low",
      "glm-5.4": "low high",
    });
    expect(offered("moonshot")).toStrictEqual({
      "kimi-k3": "low high",
      "kimi-k3.1-pro": "low high",
      "kimi-k3.1-pro-highspeed": "low high",
    });
    expect(new Set(Object.values(offered("deepseek")))).toStrictEqual(
      new Set([""])
    );
    expect(offered("openrouter")).toMatchObject({
      "deepseek/deepseek-v4.1-flash": "low high",
      "mistralai/mistral-large-4-0": "",
      "moonshotai/kimi-k3.1-pro": "low high",
      "z-ai/glm-5.4": "low high",
    });
    expect(offered("xai")).toStrictEqual({
      "grok-4.5": "low medium high",
      "grok-4.6": "low medium high",
    });
  });
});
