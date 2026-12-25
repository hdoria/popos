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
  wiki: "none" | "read";
}
export type AgentEdits = Partial<AgentFields>;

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
  wiki: agent.wiki === "read" ? "read" : "none",
});

const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

// The edits that still change something.
const differing = (edits: AgentEdits, from: AgentEdits): AgentEdits =>
  Object.fromEntries(
    Object.entries(edits).filter(
      ([field, value]) => !same(value, Reflect.get(from, field))
    )
  );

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
    ...(v.wiki === "read" || v.wiki === "none" ? { wiki: v.wiki } : {}),
  };
}

const accountNow = (): string =>
  JSON.stringify([sessionScope(), getState().you]);

let account: string | undefined;
let edits = new Map<string, AgentEdits>();
// What is on its way to the server, by agent.
const sending = new Map<string, AgentEdits>();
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
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Storage is off: nothing was kept.
  }
};

export const editsOf = (id: string): AgentEdits => mine().get(id) ?? NONE;

// A field put back as the server has it is no longer an edit, unless a save is
// about to change it there.
export const editAgent = (agent: Agent, change: AgentEdits): void => {
  const next = { ...editsOf(agent.id), ...change };
  const sent = Object.keys(sending.get(agent.id) ?? NONE);
  put(agent.id, {
    ...differing(next, fieldsOf(agent)),
    ...Object.fromEntries(
      Object.entries(next).filter(([field]) => sent.includes(field))
    ),
  });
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
  put(id, NONE);
};

// What was sent is saved, as the server wrote it. What was typed while it was on
// its way stays.
export const editsSaved = (saved: Agent, sent: AgentEdits): void => {
  if (answered(saved.id, sent)) {
    const typed = differing(editsOf(saved.id), sent);
    put(saved.id, differing(typed, fieldsOf(saved)));
  }
};

export const editsRefused = (agent: Agent, sent: AgentEdits): void => {
  if (answered(agent.id, sent)) {
    const now = agentById(getState(), agent.id) ?? agent;
    put(agent.id, differing(editsOf(agent.id), fieldsOf(now)));
  }
};

// It may have been saved or not, so every edit stays.
export const editsUnanswered = (id: string, sent: AgentEdits): void => {
  if (answered(id, sent)) {
    tell();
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
