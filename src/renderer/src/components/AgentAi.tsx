// The provider and model an agent answers through, in its editor. Whoever
// manages agents picks among the connected providers, and sees nothing of
// their keys.
import { useEffect, useId, useState } from "react";
import type { ReactNode } from "react";

import type { AiAccountOption } from "../../../shared/ai-accounts";
import { modelOf } from "../../../shared/ai-providers";
import type { AiChoice, AiOptions } from "../../../shared/ai-providers";
import { L } from "../../../shared/lang";
import { call } from "../rpc";
import { useStore } from "../store";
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

export function AgentAiField({
  onChange,
  value,
}: {
  onChange: (choice: AiChoice | null) => void;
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
  const gone = value !== null && isGone(value, options);
  const used = value ?? options.default;
  const account = options.accounts.find((a) => a.id === used?.account);
  const signedOut = account?.state === "signed-out";
  const warning =
    (gone && L("ui.agentAi.gone")) ||
    (signedOut && L("ui.agentAi.signedOut", { name: account.name }));
  const note = warning === false ? used && takes(used) : warning;
  return (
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
        className={warning === false ? "hint" : "hint hint--warn"}
        id={hint}
      >
        {note}
      </span>
    </label>
  );
}
