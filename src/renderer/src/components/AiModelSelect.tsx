// A model picked from the providers connected here: the installation's default
// (AiProviders.tsx) and an agent's own (AgentAi.tsx).
import type { ReactNode } from "react";

import type { AiAccountOption } from "../../../shared/ai-accounts";
import {
  AI_CATALOG,
  aiChoice,
  modelOf,
  modelsOf,
} from "../../../shared/ai-providers";
import type {
  AiChoice,
  AiOptions,
  AiProvider,
  KeyProvider,
} from "../../../shared/ai-providers";
import { L } from "../../../shared/lang";

const valueOf = (c: AiChoice): string =>
  [c.provider, c.model, ...(c.account === undefined ? [] : [c.account])].join(
    " "
  );

function choiceOf(value: string): AiChoice | null {
  const [provider, model, account] = value.split(" ");
  return aiChoice({ account, model, provider }) ?? null;
}

// The model's name; a model only the server's settings name keeps its id.
export const modelName = (c: { provider: AiProvider; model: string }): string =>
  modelOf(c)?.name ?? c.model;

// Whether what a choice names is no longer connected here.
export const isGone = (
  c: AiChoice,
  here: Pick<AiOptions, "accounts" | "providers">
): boolean =>
  c.account === undefined
    ? !here.providers.some((p) => p === c.provider)
    : !here.accounts.some((a) => a.id === c.account);

// A subscription's group, saying when it answers one person alone.
function groupOf(a: AiAccountOption): string {
  if (a.answers === "everyone") {
    return L("ui.aiAccounts.group", { name: a.name });
  }
  return a.mine
    ? L("ui.aiAccounts.groupMine", { name: a.name })
    : L("ui.aiAccounts.groupOne", { name: a.name });
}

export function AiModelSelect(p: {
  accounts: AiAccountOption[];
  describedBy?: string;
  disabled?: boolean;
  // What no choice means. Undefined: a choice has to be made.
  none: string | undefined;
  onChange: (choice: AiChoice | null) => void;
  providers: KeyProvider[];
  value: AiChoice | null;
}): ReactNode {
  const { value } = p;
  const gone = value !== null && isGone(value, p);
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
          label={
            value.account === undefined
              ? L("ui.aiProviders.notConnectedGroup", {
                  provider: AI_CATALOG[value.provider].name,
                })
              : L("ui.aiAccounts.goneGroup")
          }
        >
          <option value={valueOf(value)}>{modelName(value)}</option>
        </optgroup>
      )}
      {p.accounts.map((a) => (
        <optgroup key={a.id} label={groupOf(a)}>
          {modelsOf({ account: a.id, provider: a.provider }).map((m) => {
            const choice = { account: a.id, model: m.id, provider: a.provider };
            return (
              // Closed, the list shows this alone: two accounts have the same
              // models.
              <option key={m.id} value={valueOf(choice)}>
                {m.name}, {a.name}
              </option>
            );
          })}
        </optgroup>
      ))}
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
