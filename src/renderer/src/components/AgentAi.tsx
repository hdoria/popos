// The provider and model an agent answers through, in its editor. Whoever
// manages agents picks among the connected providers, and sees nothing of
// their keys.
import { useEffect, useId, useState } from "react";
import type { ReactNode } from "react";

import { modelOf } from "../../../shared/ai-providers";
import type { AiChoice, AiOptions } from "../../../shared/ai-providers";
import { L } from "../../../shared/lang";
import { call } from "../rpc";
import { useStore } from "../store";
import { AiModelSelect, modelName } from "./AiModelSelect";

function takes(choice: AiChoice): string | undefined {
  const model = modelOf(choice);
  if (model === undefined || model.pdfs) {
    return undefined;
  }
  return model.images ? L("ui.agentAi.noPdfs") : L("ui.agentAi.noFiles");
}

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
  if (options.providers.length === 0 && value === null) {
    return null;
  }
  const gone = value !== null && !options.providers.includes(value.provider);
  const used = value ?? options.default;
  const note = gone ? L("ui.agentAi.gone") : used && takes(used);
  return (
    <label className="field">
      <span className="field__label">{L("ui.agentAi.label")}</span>
      <AiModelSelect
        describedBy={hint}
        none={
          options.default === null
            ? L("ui.agentAi.noDefault")
            : L("ui.agentAi.default", { model: modelName(options.default) })
        }
        onChange={onChange}
        providers={options.providers}
        value={value}
      />
      <span className={gone ? "hint hint--warn" : "hint"} id={hint}>
        {note}
      </span>
    </label>
  );
}
