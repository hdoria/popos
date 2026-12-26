// The channels an agent is fixed in and the skills it uses, as its page changes
// them (components/AgentPicks.tsx, #286). Each one changed and not saved is a
// key among the page's edits (agent-edits.ts). Who may change what is the
// server's rule, asked here as the channel's window and the Skills page ask it:
// what this person may not change is only shown, and a channel they don't see
// never reaches this page.
import { isReleased, lastFollowerError } from "../../shared/types";
import type { Agent, Conversation, Skill } from "../../shared/types";
import { NoAnswer } from "./rpc-errors";
import { serves } from "./served";
import {
  agentById,
  canEditChannel,
  getState,
  keepSkill,
  reportAdmin,
  saveSkill,
  setChannelMembers,
} from "./store";
import type { State } from "./store";

export type PickKey = `channel:${string}` | `skill:${string}`;
export type Picks = Partial<Record<PickKey, boolean>>;

export interface PickRow {
  // Everyone has it, so it can't be given to one agent or taken from it.
  everyone: boolean;
  id: string;
  key: PickKey;
  // No other agent is left there: an empty list would open the skill to all.
  last: boolean;
  may: boolean;
  name: string;
  on: boolean;
}

type Seen = Pick<
  State,
  "agents" | "conversations" | "people" | "skills" | "you"
>;

export const isPick = (key: string): key is PickKey =>
  key.startsWith("channel:") || key.startsWith("skill:");

export const picksOf = (edits: object): [PickKey, boolean][] =>
  Object.entries(edits).flatMap(([key, on]): [PickKey, boolean][] =>
    isPick(key) && typeof on === "boolean" ? [[key, on]] : []
  );

export const channelRows = (
  s: Pick<Seen, "conversations" | "people" | "you">,
  agent: Agent
): PickRow[] => {
  // The server fixes no agent in test or archived in a channel.
  const open = isReleased(agent) && serves("setChannelMembers");
  return s.conversations.flatMap((c): PickRow[] => {
    if (c.kind !== "channel" || c.pair === true || c.archived === true) {
      return [];
    }
    const on = c.members.includes(agent.id);
    const may = open && canEditChannel(s, c);
    return on || may
      ? [
          {
            everyone: false,
            id: c.id,
            key: `channel:${c.id}`,
            last: false,
            may,
            name: `#${c.name}`,
            on,
          },
        ]
      : [];
  });
};

export const skillRows = (
  s: Pick<Seen, "agents" | "people" | "skills" | "you">,
  agent: Agent
): PickRow[] => {
  const open = !agent.archived && serves("saveSkill") && reportAdmin(s);
  // Who is still here, as the Skills page counts them.
  const here = new Set(
    s.agents.filter((a) => a.deleted !== true).map((a) => a.id)
  );
  return s.skills.flatMap((k): PickRow[] => {
    const everyone = k.agents.length === 0;
    // One in test has only what names it, until its release.
    const on = everyone ? agent.testing !== true : k.agents.includes(agent.id);
    const may = open && !everyone;
    return k.state === "active" && (on || may)
      ? [
          {
            everyone,
            id: k.id,
            key: `skill:${k.id}`,
            last:
              on &&
              !everyone &&
              !k.agents.some((id) => id !== agent.id && here.has(id)),
            may,
            name: k.name,
            on,
          },
        ]
      : [];
  });
};

const rowsOf = (s: Seen, agent: Agent): PickRow[] => [
  ...channelRows(s, agent),
  ...skillRows(s, agent),
];

// What the server has now, of what this person may change.
export const picksNow = (agent: Agent): Picks =>
  Object.fromEntries(
    rowsOf(getState(), agent)
      .filter((row) => row.may)
      .map((row) => [row.key, row.on])
  );

const channelWith = async (
  c: Conversation,
  agentId: string,
  on: boolean
): Promise<void> => {
  const others = c.members.filter((id) => id !== agentId);
  await setChannelMembers(c.id, on ? [...others, agentId] : others);
};

const skillWith = async (
  k: Skill,
  agentId: string,
  on: boolean
): Promise<void> => {
  const { body, description, id, name } = k;
  const others = k.agents.filter((a) => a !== agentId);
  const agents = on ? [...others, agentId] : others;
  // The revision this list came from: the server refuses it over another one.
  keepSkill(
    await saveSkill({ agents, body, description, id, name }, k.updatedAt)
  );
};

// Worked out from what the server said last, right before it goes, so what
// someone else changed since the click stays. False when there is nothing here
// to send it to: the skills leave the page for a moment whenever they are read
// again (syncSkills in store.ts), and it may no longer be theirs to change.
const sendPick = async (
  agentId: string,
  key: PickKey,
  on: boolean,
  again: boolean
): Promise<boolean> => {
  const s = getState();
  const agent = agentById(s, agentId);
  const row = agent && rowsOf(s, agent).find((r) => r.key === key);
  if (agent === undefined || row === undefined) {
    return false;
  }
  if (row.on === on && !again) {
    return true;
  }
  if (!row.may) {
    return false;
  }
  const channel = s.conversations.find((c) => `channel:${c.id}` === key);
  if (channel !== undefined) {
    await channelWith(channel, agentId, on);
    return true;
  }
  // Someone took the others off after the click.
  if (row.last && !on) {
    throw new Error(lastFollowerError(agent.name, row.name));
  }
  const skill = s.skills.find((k) => k.id === row.id);
  if (skill === undefined) {
    return false;
  }
  await skillWith(skill, agentId, on);
  return true;
};

export interface PicksAnswer {
  // What is not here nor in `failed` never left, and is still to save.
  done: Picks;
  failed: { error: unknown; key: PickKey }[];
  // The network went with this one, which may be saved, and the rest never left.
  lost?: PickKey;
}

// One at a time: a refusal keeps only its own from being saved. What an earlier
// save got no answer for (`unanswered`) goes even if it seems to change nothing.
export const sendPicks = async (
  agentId: string,
  picks: [PickKey, boolean][],
  unanswered: Picks
): Promise<PicksAnswer> => {
  const answer: PicksAnswer = { done: {}, failed: [] };
  for (const [key, on] of picks) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- in turn, so a lost network ends it at the first
      if (await sendPick(agentId, key, on, Object.hasOwn(unanswered, key))) {
        answer.done[key] = on;
      }
    } catch (error) {
      answer.failed.push({ error, key });
      if (error instanceof NoAnswer) {
        answer.lost = key;
        break;
      }
    }
  }
  return answer;
};
