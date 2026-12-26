// What someone changed on an agent's page and has not saved
// (components/PostgresAgentPage.tsx): only the fields that differ from what the
// server says, so a save leaves the others as another manager may have left
// them. Kept while they go to another screen, and in this tab through a reload,
// for the account that typed them.
import { useSyncExternalStore } from "react";

import { AGENT_COLORS } from "../../shared/agents";
import type { AgentLook } from "../../shared/agents";
import { aiChoice } from "../../shared/ai-providers";
import type { AiChoice } from "../../shared/ai-providers";
import { AGENT_EFFORTS } from "../../shared/effort";
import type { AgentEffort } from "../../shared/effort";
import { TAB_TEXTS } from "../../shared/tab-texts";
import type { Agent } from "../../shared/types";
import { isPick, picksNow, picksOf } from "./agent-picks";
import type { PickKey, PickRow, Picks } from "./agent-picks";
import { lookOf } from "./components/AgentIdentityFields";
import { sessionScope } from "./session";
import { agentById, getState } from "./store";

export interface AgentFields {
  // Null is the installation's default.
  ai: AiChoice | null;
  effort: AgentEffort;
  handle: string;
  instructions: string;
  look: AgentLook;
  name: string;
  role: string;
  web: boolean;
  webSearch: boolean;
  wiki: "none" | "read";
}
// With the channels and skills it gets or loses, one key each (agent-picks.ts).
export type AgentEdits = Partial<AgentFields> & Picks;

const KEY = TAB_TEXTS.agentEdits;
const NONE: AgentEdits = {};

export const fieldsOf = (agent: Agent): AgentFields => ({
  ai: agent.ai ?? null,
  effort: AGENT_EFFORTS.find((e) => e === agent.effort) ?? "low",
  handle: agent.handle,
  instructions: agent.instructions,
  look: lookOf(agent),
  name: agent.name,
  role: agent.role,
  web: agent.web === true,
  webSearch: agent.webSearch === true,
  wiki: agent.wiki === "read" ? "read" : "none",
});

// What the server has, field by field and pick by pick.
const serverHas = (agent: Agent): AgentEdits => ({
  ...fieldsOf(agent),
  ...picksNow(agent),
});

const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

export const editsWhere = (
  edits: AgentEdits,
  keeps: (field: string, value: unknown) => boolean
): AgentEdits => {
  const left = { ...edits };
  for (const [field, value] of Object.entries(edits)) {
    if (!keeps(field, value)) {
      Reflect.deleteProperty(left, field);
    }
  }
  return left;
};

// The edits that still change something.
const differing = (edits: AgentEdits, from: AgentEdits): AgentEdits =>
  editsWhere(edits, (field, value) => !same(value, Reflect.get(from, field)));

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isLook = (v: unknown): v is AgentLook =>
  isObject(v) && AGENT_COLORS.some((c) => c === v.color);

// An earlier version of the page may have written what this one reads.
function readEdits(v: unknown): AgentEdits {
  if (!isObject(v)) {
    return NONE;
  }
  const text = (field: "handle" | "instructions" | "name" | "role") => {
    const value = v[field];
    return typeof value === "string" ? { [field]: value } : {};
  };
  const effort = AGENT_EFFORTS.find((e) => e === v.effort);
  const ai = v.ai === null ? null : aiChoice(v.ai);
  return {
    ...text("handle"),
    ...text("instructions"),
    ...text("name"),
    ...text("role"),
    ...(effort === undefined ? {} : { effort }),
    ...(ai === undefined ? {} : { ai }),
    ...(isLook(v.look) ? { look: lookOf(v.look) } : {}),
    ...(typeof v.web === "boolean" ? { web: v.web } : {}),
    ...(typeof v.webSearch === "boolean" ? { webSearch: v.webSearch } : {}),
    ...(v.wiki === "read" || v.wiki === "none" ? { wiki: v.wiki } : {}),
    ...Object.fromEntries(picksOf(v)),
  };
}

const accountNow = (): string =>
  JSON.stringify([sessionScope(), getState().you]);

let account: string | undefined;
let edits = new Map<string, AgentEdits>();
// What is on its way to the server, by agent.
const sending = new Map<string, AgentEdits>();
// The picks whose save got no answer, as they were sent, by agent: the server may
// have them.
const unanswered = new Map<string, Picks>();
const listeners = new Set<() => void>();
// Until this page goes, which is a moment after it hears that this device was
// signed out. Signing in again opens another page, which starts without this.
let signedOut = false;

function restore(): Map<string, AgentEdits> {
  try {
    const kept: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    if (!isObject(kept) || kept.account !== account) {
      // Someone else's in this tab are not left for the next person to find.
      sessionStorage.removeItem(KEY);
    } else if (isObject(kept.edits)) {
      return new Map(
        Object.entries(kept.edits).map(([id, e]) => [id, readEdits(e)])
      );
    }
  } catch {
    // Nothing kept, or storage is off: the page starts from what the server says.
  }
  return new Map();
}

// Another account in this window starts with none of these.
function mine(): Map<string, AgentEdits> {
  const now = accountNow();
  if (account !== now) {
    account = now;
    edits = restore();
    sending.clear();
    unanswered.clear();
  }
  return edits;
}

// As soon as the page knows who it is (App.tsx).
export const dropOthersEdits = (): void => {
  if (getState().you !== "") {
    mine();
  }
};

const tell = (): void => {
  for (const listener of listeners) {
    listener();
  }
};

// Every change goes through here, so a page that was signed out keeps no more.
function put(id: string, next: AgentEdits): void {
  if (signedOut) {
    return;
  }
  const all = mine();
  if (Object.keys(next).length === 0) {
    all.delete(id);
  } else {
    all.set(id, next);
  }
  try {
    if (all.size === 0) {
      sessionStorage.removeItem(KEY);
    } else {
      sessionStorage.setItem(
        KEY,
        JSON.stringify({ account, edits: Object.fromEntries(all) })
      );
    }
  } catch {
    // Storage is off or full: they last while the page is open.
  }
  tell();
}

// This device was signed out: nothing they changed stays in it.
export const forgetAgentEdits = (): void => {
  signedOut = true;
  edits.clear();
  sending.clear();
  unanswered.clear();
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Storage is off: nothing was kept.
  }
};

export const editsOf = (id: string): AgentEdits => mine().get(id) ?? NONE;

// To send again even when the page already shows them so: it may not have heard
// yet of the save that got no answer.
export const unansweredPicks = (id: string): Picks => unanswered.get(id) ?? {};

// Whether a save is about to change the field on the server, or may have.
const unsure = (id: string, field: string): boolean =>
  [sending.get(id) ?? NONE, unansweredPicks(id)].some((sent) =>
    Object.hasOwn(sent, field)
  );

// The edits that still change something, or may: one put back as the server had
// it, after it was sent, undoes that save.
const standing = (id: string, some: AgentEdits, from: AgentEdits): AgentEdits =>
  editsWhere(
    some,
    (field, value) =>
      unsure(id, field) || !same(value, Reflect.get(from, field))
  );

export const editAgent = (agent: Agent, change: AgentEdits): void => {
  const next = { ...editsOf(agent.id), ...change };
  put(agent.id, standing(agent.id, next, serverHas(agent)));
};

// Without the picks that change nothing any more, by the `rows` on the page: a
// channel or a skill that went away, or that someone else settled. One on its
// way stays, whatever its row says before the answer.
export const editsStanding = (
  id: string,
  some: AgentEdits,
  rows: PickRow[]
): AgentEdits =>
  editsWhere(
    some,
    (field, on) =>
      !isPick(field) ||
      rows.some(
        (row) =>
          row.key === field && row.may && (row.on !== on || unsure(id, field))
      )
  );

// A pick someone else settled is done with: it doesn't come back if they undo
// it later. One whose row is only missing stays, as its list may be on its way
// again.
export const dropSettled = (id: string, rows: PickRow[]): void => {
  const shows = (field: string, on: unknown): boolean =>
    rows.some((row) => row.key === field && row.on === on);
  // The server had it after all.
  unanswered.set(
    id,
    editsWhere(unansweredPicks(id), (key, on) => !shows(key, on))
  );
  const all = editsOf(id);
  const left = editsWhere(
    all,
    (field, on) => unsure(id, field) || !shows(field, on)
  );
  if (Object.keys(left).length < Object.keys(all).length) {
    put(id, left);
  }
};

export const savingEdits = (id: string, sent: AgentEdits): void => {
  mine();
  sending.set(id, sent);
  tell();
};

// Whether the answer is to that save, and not to one of who was here before.
const answered = (id: string, sent: AgentEdits): boolean => {
  mine();
  return sending.get(id) === sent && sending.delete(id);
};

export const discardEdits = (id: string): void => {
  unanswered.delete(id);
  put(id, NONE);
};

// Only a pick that is `done` stops being in doubt: one that was refused, or that
// never left, may still have been saved by the save before.
const settleDoubt = (id: string, done: AgentEdits): void => {
  unanswered.set(
    id,
    editsWhere(unansweredPicks(id), (key) => !Object.hasOwn(done, key))
  );
};

// What was sent is saved, as the server wrote it, or only `done` of it. What was
// typed while it was on its way stays.
export const editsSaved = (
  saved: Agent,
  sent: AgentEdits,
  done: AgentEdits = sent
): void => {
  if (answered(saved.id, sent)) {
    settleDoubt(saved.id, done);
    const typed = differing(editsOf(saved.id), done);
    const now = { ...serverHas(saved), ...Object.fromEntries(picksOf(done)) };
    put(saved.id, standing(saved.id, typed, now));
  }
};

export const editsRefused = (agent: Agent, sent: AgentEdits): void => {
  if (answered(agent.id, sent)) {
    const now = agentById(getState(), agent.id) ?? agent;
    put(agent.id, standing(agent.id, editsOf(agent.id), serverHas(now)));
  }
};

// It may have been saved or not, so every edit stays but the `done` ones, which
// were answered before the network went. Of the picks only the `lost` one left,
// so another that was put back changes nothing.
export const editsUnanswered = (
  agent: Agent,
  sent: AgentEdits,
  done: AgentEdits = NONE,
  lost?: PickKey
): void => {
  if (answered(agent.id, sent)) {
    settleDoubt(agent.id, done);
    if (lost !== undefined) {
      // One lost twice keeps what was sent first: the page shows the opposite,
      // and knows more only once it shows that.
      unanswered.set(agent.id, {
        [lost]: sent[lost],
        ...unansweredPicks(agent.id),
      });
    }
    const now = agentById(getState(), agent.id) ?? agent;
    const typed = differing(editsOf(agent.id), done);
    put(agent.id, standing(agent.id, typed, picksNow(now)));
  }
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useAgentEdits = (id: string): AgentEdits =>
  useSyncExternalStore(subscribe, () => editsOf(id));

// Known here, for who leaves the page and comes back before the answer.
export const useSavingEdits = (id: string): boolean =>
  useSyncExternalStore(subscribe, () => sending.has(id));
