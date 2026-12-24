// What an agent is here, how it looks, how much it thinks and what it is told: each value as it
// may be stored, or a refusal (src/core/postgres/agents.ts).
import { isDeepStrictEqual } from "node:util";

import { AGENT_COLORS, AGENT_LIMITS, refuseAgent } from "../../shared/agents";
import type { AgentLook, AgentRecord } from "../../shared/agents";
import { AGENT_EFFORTS } from "../../shared/effort";
import type { AgentEffort } from "../../shared/effort";
import { cleanLook } from "../agent-look";
import { isRecord } from "../ai/service";
import { cleanName } from "../people-rules";

function agentInstructions(v: unknown): string {
  const text = typeof v === "string" ? v.trim() : refuseAgent("invalid");
  return text.length > AGENT_LIMITS.instructions ||
    Buffer.byteLength(text) > AGENT_LIMITS.instructionBytes
    ? refuseAgent("too-long")
    : text;
}

// One line, since it goes into what the model reads as one, and cleaned as a
// name is, since everyone reads it.
function agentRole(v: unknown): string {
  const role =
    typeof v === "string"
      ? cleanName(v.replaceAll(/\s+/gu, " "))
      : refuseAgent("invalid");
  return role.length > AGENT_LIMITS.role ? refuseAgent("too-long") : role;
}

// Null: the look made from the agent's id. Anything the pages could not draw,
// and any field that is not of a look, is refused.
function agentLook(v: unknown): AgentLook | undefined {
  if (v === null) {
    return undefined;
  }
  const asked: Partial<AgentLook> = isRecord(v) ? v : refuseAgent("invalid");
  const { avatar, avatarFinish, customColor } = cleanLook(asked);
  const look: AgentLook = {
    color:
      AGENT_COLORS.find((c) => c === asked.color) ?? refuseAgent("invalid"),
    ...(customColor === undefined ? {} : { customColor }),
    ...(avatar === undefined ? {} : { avatar }),
    ...(avatarFinish === undefined ? {} : { avatarFinish }),
  };
  const lost = Object.entries(asked).some(
    ([key, value]) => value !== undefined && !Object.hasOwn(look, key)
  );
  return lost ? refuseAgent("invalid") : look;
}

const agentEffort = (v: unknown): AgentEffort =>
  AGENT_EFFORTS.find((e) => e === v) ?? refuseAgent("invalid");

export interface Identity {
  role: string;
  effort: AgentEffort;
  look: AgentLook | null;
  instructions: string;
}

export type AskedIdentity = Partial<Record<keyof Identity, unknown>>;

// What an agent is after a call that says some of it. The rest stays, or is
// nothing for a new agent.
export const identityOf = (
  asked: AskedIdentity,
  old: Partial<AgentRecord> = {}
): Identity => ({
  effort:
    asked.effort === undefined
      ? (old.effort ?? "low")
      : agentEffort(asked.effort),
  instructions:
    asked.instructions === undefined
      ? (old.instructions ?? "")
      : agentInstructions(asked.instructions),
  look: (asked.look === undefined ? old.look : agentLook(asked.look)) ?? null,
  role: asked.role === undefined ? (old.role ?? "") : agentRole(asked.role),
});

export const identityChanges = (next: Identity, old: AgentRecord): string[] => {
  const was = identityOf({}, old);
  return (["role", "look", "effort", "instructions"] as const).filter(
    (field) => !isDeepStrictEqual(next[field], was[field])
  );
};
