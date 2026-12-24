// The provider and model an agent answers through, in its editor. Whoever
// manages agents picks among the connected providers, and sees nothing of
// their keys.
import { useEffect, useId, useState } from "react";
import type { ReactNode } from "react";

import type { AiAccountOption } from "../../../shared/ai-accounts";
import { modelOf } from "../../../shared/ai-providers";
import type { AiChoice, AiOptions } from "../../../shared/ai-providers";
import type { AgentEffort } from "../../../shared/effort";
import { L } from "../../../shared/lang";
import { call } from "../rpc";
import { useStore } from "../store";
import { AgentEffortField } from "./AgentEffort";
import { AiModelSelect, isGone, modelName } from "./AiModelSelect";

function takes(choice: AiChoice): string | undefined {
  const model = modelOf(choice);
  if (model === undefined || model.pdfs) {
    return undefined;
  }
  return model.images ? L("ui.agentAi.noPdfs") : L("ui.agentAi.noFiles");
}

const nameWithAccount = (
  choice: AiChoice,
  accounts: readonly AiAccountOption[]
): string =>
  [
    modelName(choice),
    ...accounts.filter((a) => a.id === choice.account).map((a) => a.name),
  ].join(", ");

// Why some or all of who talks to the agent gets no answer from its account.
function warningOf(account: AiAccountOption): string | undefined {
  const { answers, mine, name, state } = account;
  if (answers === "nobody") {
    return L("ui.agentAi.nobody", { name });
  }
  if (state === "signed-out") {
    return L("ui.agentAi.signedOut", { name });
  }
  if (answers === "everyone") {
    return undefined;
  }
  return mine
    ? L("ui.agentAi.onlyYou", { name })
    : L("ui.agentAi.onlyOne", { name });
}

function warningFor(
  value: AiChoice | null,
  options: AiOptions
): string | undefined {
  if (value !== null && isGone(value, options)) {
    return L("ui.agentAi.gone");
  }
  const used = value ?? options.default;
  const account = options.accounts.find((a) => a.id === used?.account);
  return account && warningOf(account);
}

export function AgentAiField({
  effort,
  onChange,
  onEffort,
  onAttention,
  title,
  value,
}: {
  effort: AgentEffort;
  onChange: (choice: AiChoice | null) => void;
  onEffort: (effort: AgentEffort) => void;
  // Someone gets no answer as it is, which a folded field would hide.
  onAttention?: () => void;
  // A section of a page, when there is something to pick.
  title?: string;
  value: AiChoice | null;
}): ReactNode {
  const rev = useStore((s) => s.aiRev);
  const hint = useId();
  const [options, setOptions] = useState<AiOptions | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const read = async (): Promise<void> => {
      try {
        const found = await call("aiOptions");
        if (live) {
          setOptions(found);
          setFailed(false);
        }
      } catch {
        if (live) {
          setFailed(true);
        }
      }
    };
    read().catch(() => {
      setFailed(true);
    });
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- it says the list is old
  }, [rev]);

  const warning = options === null ? undefined : warningFor(value, options);
  const unset =
    options !== null &&
    options.providers.length + options.accounts.length > 0 &&
    (value ?? options.default) === null;
  const attention = unset || warning !== undefined;
  useEffect(() => {
    if (attention) {
      onAttention?.();
    }
  }, [attention, onAttention]);

  if (options === null) {
    return failed ? <p className="hint">{L("ui.agentAi.failed")}</p> : null;
  }
  // Nothing to pick from, and nothing picked: the default says it all.
  if (
    options.providers.length === 0 &&
    options.accounts.length === 0 &&
    value === null
  ) {
    return null;
  }
  const used = value ?? options.default;
  const model = used ? modelOf(used) : undefined;
  const note = warning ?? (used && takes(used));
  const fields = (
    <>
      <label className="field">
        <span className="field__label">{L("ui.agentAi.label")}</span>
        <AiModelSelect
          accounts={options.accounts}
          describedBy={hint}
          none={
            options.default === null
              ? L("ui.agentAi.noDefault")
              : L("ui.agentAi.default", {
                  model: nameWithAccount(options.default, options.accounts),
                })
          }
          onChange={onChange}
          providers={options.providers}
          value={value}
        />
        <span
          className={warning === undefined ? "hint" : "hint hint--warn"}
          id={hint}
        >
          {note}
        </span>
      </label>
      {model !== undefined && (
        <AgentEffortField model={model} onChange={onEffort} value={effort} />
      )}
    </>
  );
  return title === undefined ? (
    fields
  ) : (
    <section className="lgroup">
      <div className="lgroup__head">
        <h2>{title}</h2>
      </div>
      <div className="lgroup__box">
        <div className="agent-page__model">{fields}</div>
      </div>
    </section>
  );
}
