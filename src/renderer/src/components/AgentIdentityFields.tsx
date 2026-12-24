// What an agent is here and how it looks, in its editor on PostgreSQL
// (PostgresAgents.tsx). The server draws no picture of the person's own, so the
// picker offers the colors, the characters and their finishes.
import { useId, useState } from "react";
import type { ReactNode } from "react";

import { AGENT_COLORS, AGENT_LIMITS } from "../../../shared/agents";
import type { AgentLook } from "../../../shared/agents";
import { L } from "../../../shared/lang";
import type { Agent } from "../../../shared/types";
import { ColorPicker, LookPicker, lookSummary } from "./LookPicker";
import { AgentAvatar } from "./ui";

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

export function AgentLookField({
  name,
  onChange,
  value,
}: {
  name: string;
  onChange: (look: AgentLook) => void;
  value: AgentLook;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const agent = { name: name.trim() || "?", ...value };
  const patch = (change: Partial<Agent>): void => {
    onChange(lookOf({ ...agent, ...change }));
  };
  return (
    <div className="field">
      <span className="field__label">{L("ui.pages.look")}</span>
      <div className="agent-look">
        <AgentAvatar agent={agent} size={32} still />
        <span className="grow">{lookSummary(agent).join(" · ")}</span>
        <button
          aria-controls={panel}
          aria-expanded={open}
          className="btn btn--sm"
          onClick={() => {
            setOpen(!open);
          }}
          type="button"
        >
          {L(open ? "ui.agentIdentity.done" : "ui.agentIdentity.change")}
        </button>
      </div>
      {open && (
        <div className="agent-look__panel" id={panel}>
          <span className="field__label">{L("ui.pages.color")}</span>
          <ColorPicker agent={agent} patch={patch} />
          <span className="field__label">{L("ui.pages.face")}</span>
          <LookPicker agent={agent} patch={patch} pictures={false} />
        </div>
      )}
    </div>
  );
}
