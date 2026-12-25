// How much an agent thinks before it answers, in its editor, under its model.
// The choice stays with the agent: another model may take less of it.
import { useId } from "react";
import type { ReactNode } from "react";

import type { AiModel } from "../../../shared/ai-providers";
import { AGENT_EFFORTS, effortWith } from "../../../shared/effort";
import type { AgentEffort } from "../../../shared/effort";
import { L } from "../../../shared/lang";
import { EFFORTS } from "../../../shared/types";

export const effortName = (effort: AgentEffort): string =>
  EFFORTS.find((e) => e.id === effort)?.label ?? effort;

export function AgentEffortField({
  model,
  onChange,
  value,
}: {
  model: AiModel;
  onChange: (effort: AgentEffort) => void;
  value: AgentEffort;
}): ReactNode {
  const hint = useId();
  const used = effortWith(model.efforts, value);
  if (model.efforts.length < 2) {
    return value === "low" ? null : (
      <p className="hint">{L("ui.agentEffort.none", { model: model.name })}</p>
    );
  }
  return (
    <label className="field">
      <span className="field__label">{L("ui.agentEffort.label")}</span>
      <select
        aria-describedby={hint}
        onChange={(event) => {
          onChange(
            AGENT_EFFORTS.find((e) => e === event.target.value) ?? "low"
          );
        }}
        value={value}
      >
        {AGENT_EFFORTS.filter(
          (e) => e === value || model.efforts.includes(e)
        ).map((e) => (
          <option key={e} value={e}>
            {model.efforts.includes(e)
              ? effortName(e)
              : L("ui.agentEffort.asOther", {
                  asked: effortName(e),
                  used: effortName(used),
                })}
          </option>
        ))}
      </select>
      <span className="hint" id={hint}>
        {used === value
          ? L("ui.agentEffort.hint")
          : L("ui.agentEffort.less", {
              asked: effortName(value),
              used: effortName(used),
            })}
      </span>
    </label>
  );
}
