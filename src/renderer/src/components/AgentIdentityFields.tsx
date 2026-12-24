// What an agent is here and how it looks on PostgreSQL, where it is made
// (NewAgentJob.tsx) and on its page (AgentProfile.tsx).
import type { ReactNode } from "react";

import { AGENT_COLORS, AGENT_LIMITS } from "../../../shared/agents";
import type { AgentLook } from "../../../shared/agents";
import { L } from "../../../shared/lang";

export function AgentRoleField({
  onChange,
  value,
}: {
  onChange: (role: string) => void;
  value: string;
}): ReactNode {
  return (
    <label className="field">
      <span className="field__label">{L("ui.pages.role")}</span>
      <input
        maxLength={AGENT_LIMITS.role}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        placeholder={L("ui.pages.eGEngineering")}
        value={value}
      />
      <span className="hint">{L("ui.agentIdentity.roleHint")}</span>
    </label>
  );
}

// What a new agent starts with: one of the colors, so that they differ.
export const newLook = (): AgentLook => ({
  color: AGENT_COLORS[Math.floor(Math.random() * AGENT_COLORS.length)] ?? "sky",
});

export const lookOf = ({
  avatar,
  avatarFinish,
  color,
  customColor,
}: AgentLook): AgentLook => ({ avatar, avatarFinish, color, customColor });
