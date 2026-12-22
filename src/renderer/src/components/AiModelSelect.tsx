// A model picked from the providers connected here: the installation's default
// (AiProviders.tsx) and an agent's own (AgentAi.tsx).
import type { ReactNode } from "react";

import { AI_CATALOG, aiChoice, modelOf } from "../../../shared/ai-providers";
import type { AiChoice, AiProvider } from "../../../shared/ai-providers";
import { L } from "../../../shared/lang";

const valueOf = (c: AiChoice): string => `${c.provider} ${c.model}`;

function choiceOf(value: string): AiChoice | null {
  const [provider, model] = value.split(" ");
  return aiChoice({ model, provider }) ?? null;
}

// The model's name; a model only the server's settings name keeps its id.
export const modelName = (c: { provider: AiProvider; model: string }): string =>
  modelOf(c)?.name ?? c.model;

export function AiModelSelect(p: {
  describedBy?: string;
  disabled?: boolean;
  // What no choice means. Undefined: a choice has to be made.
  none: string | undefined;
  onChange: (choice: AiChoice | null) => void;
  providers: readonly AiProvider[];
  value: AiChoice | null;
}): ReactNode {
  const { value } = p;
  const gone = value !== null && !p.providers.includes(value.provider);
  return (
    <select
      aria-describedby={p.describedBy}
      className="truncate"
      disabled={p.disabled}
      onChange={(e) => {
        p.onChange(choiceOf(e.target.value));
      }}
      value={value === null ? "" : valueOf(value)}
    >
      <option disabled={p.none === undefined} value="">
        {p.none ?? L("ui.aiProviders.choose")}
      </option>
      {gone && (
        <optgroup
          label={L("ui.aiProviders.notConnectedGroup", {
            provider: AI_CATALOG[value.provider].name,
          })}
        >
          <option value={valueOf(value)}>{modelName(value)}</option>
        </optgroup>
      )}
      {p.providers.map((provider) => (
        <optgroup key={provider} label={AI_CATALOG[provider].name}>
          {AI_CATALOG[provider].models.map((m) => (
            <option key={m.id} value={valueOf({ model: m.id, provider })}>
              {m.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
