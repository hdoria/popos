// What an agent is here and how it looks, in its editor on PostgreSQL
// (PostgresAgents.tsx). The server draws no picture of the person's own, so the
// picker offers the colors, the characters and their finishes.
import { useEffect, useId, useRef, useState } from "react";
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
  const toggle = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLDivElement>(null);
  const id = useId();
  // Only the look closes: while it is open, the dialog leaves Esc to it
  // (Modal.tsx).
  useEffect(() => {
    const close = (event: KeyboardEvent): void => {
      if (
        event.key === "Escape" &&
        event.target instanceof Element &&
        field.current?.contains(event.target) === true
      ) {
        setOpen(false);
        toggle.current?.focus();
      }
    };
    if (open) {
      window.addEventListener("keydown", close);
    }
    return () => {
      window.removeEventListener("keydown", close);
    };
  }, [open]);
  const agent = { name: name.trim() || "?", ...value };
  const patch = (change: Partial<Agent>): void => {
    onChange(lookOf({ ...agent, ...change }));
  };
  return (
    <div className={open ? "field agent-look-open" : "field"} ref={field}>
      <span className="field__label" id={`${id}-label`}>
        {L("ui.pages.look")}
      </span>
      <div className="agent-look">
        <AgentAvatar agent={agent} size={32} still />
        <span className="grow">{lookSummary(agent).join(" · ")}</span>
        <button
          aria-controls={open ? `${id}-panel` : undefined}
          aria-describedby={`${id}-label`}
          aria-expanded={open}
          className="btn btn--sm"
          onClick={() => {
            setOpen(!open);
          }}
          ref={toggle}
          type="button"
        >
          {L(open ? "ui.agentIdentity.done" : "ui.agentIdentity.change")}
        </button>
      </div>
      {open && (
        <div
          aria-labelledby={`${id}-label`}
          className="agent-look__panel"
          id={`${id}-panel`}
          role="group"
        >
          <span className="field__label">{L("ui.pages.color")}</span>
          <ColorPicker agent={agent} patch={patch} />
          <span className="field__label">{L("ui.pages.face")}</span>
          <LookPicker agent={agent} patch={patch} pictures={false} />
        </div>
      )}
    </div>
  );
}
