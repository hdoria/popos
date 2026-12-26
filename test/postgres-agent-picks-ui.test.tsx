// The channels and skills an agent's page changes
// (src/renderer/src/components/AgentPicks.tsx), with the real store and a
// stand-in for the server that keeps its rules: the revision a skill is saved
// over, and who may change what.
import { parseHTML } from "linkedom";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { NoAnswer } from "../src/renderer/src/rpc-errors";
import { setServed } from "../src/renderer/src/served";
import { toAgent } from "../src/shared/agents";
import { agentsAfter } from "../src/shared/channel-agents";
import type { AgentsChange } from "../src/shared/channel-agents";
import { L, setLang } from "../src/shared/lang";
import type { CoreEvent, Method } from "../src/shared/rpc";
import { lastFollowerError } from "../src/shared/types";
import type { Agent, Conversation, Person, Skill } from "../src/shared/types";

const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
const kept = new Map<string, string>();
const nothing = (): void => undefined;
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  document,
  history: { replaceState: nothing },
  localStorage: { getItem: () => null, removeItem: nothing, setItem: nothing },
  location: { hash: "#/agent/desk", pathname: "/", search: "" },
  matchMedia: () => ({
    addEventListener: nothing,
    matches: false,
    removeEventListener: nothing,
  }),
  sessionStorage: {
    getItem: (key: string) => kept.get(key) ?? null,
    removeItem: (key: string) => kept.delete(key),
    setItem: (key: string, value: string) => kept.set(key, value),
  },
  window,
});
Object.assign(document, { oninput: null });
// Linkedom keeps no focus: what has it here, as in a browser. What is gone has
// none.
const focus: { on?: Element } = {};
Object.defineProperty(window.HTMLElement.prototype, "focus", {
  value(this: HTMLElement) {
    focus.on = this;
    this.dispatchEvent(new window.Event("focusin", { bubbles: true }));
  },
});
Object.defineProperty(document, "activeElement", {
  configurable: true,
  get: () =>
    focus.on !== undefined && document.body.contains(focus.on)
      ? focus.on
      : document.body,
});

const agentOf = (id: string, more: Partial<Agent> = {}): Agent => ({
  ...toAgent(
    {
      createdAt: 1,
      handle: id,
      id,
      instructions: "",
      name: `Agent ${id}`,
      updatedAt: 1,
      wiki: "none",
    },
    true
  ),
  ...more,
});
const channel = (
  id: string,
  members: string[],
  more: Partial<Conversation> = {}
): Conversation => ({
  createdAt: 1,
  createdBy: "oak",
  id,
  kind: "channel",
  members,
  name: id,
  unread: 0,
  ...more,
});
const skill = (
  id: string,
  agents: string[],
  more: Partial<Skill> = {}
): Skill => ({
  agents,
  body: `Steps of ${id}`,
  createdAt: 1,
  description: `When ${id}`,
  id,
  name: id,
  state: "active",
  updatedAt: 10,
  ...more,
});
const person = (id: string, role: Person["role"]): Person => ({
  about: "",
  id,
  name: `Person ${id}`,
  role,
});

const METHODS: Method[] = [
  "snapshot",
  "listSkills",
  "saveSkill",
  "setChannelMembers",
  "updateAgent",
];
const start = () => ({
  agents: [agentOf("desk"), agentOf("books")],
  channels: [
    channel("buying", ["desk"]),
    channel("money", ["books"]),
    channel("aside", ["books"], { archived: true }),
    channel("two", [], { pair: true, people: [{ id: "fern", since: 1 }] }),
    // Closed, and looked after by someone else: not even an administrator
    // changes it.
    channel("board", ["books"], {
      people: [
        { id: "fern", since: 1 },
        { id: "oak", since: 1 },
      ],
    }),
  ],
  skills: [
    skill("greet", []),
    skill("report", ["books"]),
    skill("shared", ["books", "desk"]),
    skill("only", ["desk"]),
    skill("old", ["books"], { state: "archived" }),
  ],
});
let db = start();
let lost = new Set<string>();
let refused = new Map<string, string>();
// What the server saves without the page hearing of it, nor of its answer.
let unheard = new Set<string>();
// Runs right before the server takes the call, as another person's change.
let before: () => void = nothing;
// The answers to one method that wait for `arrive`, with what the server says
// before them, while the page has none.
let onTheWay: { late: (() => void)[]; of: string } | undefined;
const hold = (of: string): void => {
  onTheWay = { late: [], of };
};
const sent: [string, unknown][] = [];

interface Asked {
  id: number;
  method: string;
  params: never;
}
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: (_asked: Asked): void => undefined,
};
const emit = (event: CoreEvent): void => {
  port.onmessage({ data: { event } });
};
Object.assign(window, {
  __TUCANO_WEB__: true,
  tucano: {
    connect: () => {
      const event = new window.Event("message");
      Object.assign(event, {
        data: "core:port",
        ports: [port],
        source: window,
      });
      window.dispatchEvent(event);
    },
    onNavigate: nothing,
    viewing: nothing,
  },
});

const takes = (id: string): void => {
  if (lost.has(id)) {
    throw new NoAnswer();
  }
  const why = refused.get(id);
  if (why !== undefined) {
    throw new Error(why);
  }
};
const heard = (id: string): void => {
  if (unheard.has(id)) {
    throw new NoAnswer();
  }
};
const saveSkill = (p: { expectedAt?: number; skill: Skill }): Skill => {
  takes(p.skill.id);
  const old = db.skills.find((k) => k.id === p.skill.id);
  if (old === undefined || old.updatedAt !== p.expectedAt) {
    throw new Error(L("core.wiki.thisPageChangedSinceItWas"));
  }
  const saved = { ...old, ...p.skill, updatedAt: old.updatedAt + 1 };
  db.skills = db.skills.map((k) => (k.id === saved.id ? saved : k));
  heard(saved.id);
  return structuredClone(saved);
};
const setMembers = (p: AgentsChange & { id: string }): void => {
  takes(p.id);
  db.channels = db.channels.map((c) =>
    c.id === p.id ? { ...c, members: agentsAfter(c.members, p, () => true) } : c
  );
  heard(p.id);
  const now = db.channels.find((c) => c.id === p.id);
  if (now !== undefined) {
    const conversation = structuredClone(now);
    const say = (): void => {
      emit({ conversation, type: "conversation" });
    };
    if (onTheWay?.of === "setChannelMembers") {
      onTheWay.late.push(say);
    } else {
      say();
    }
  }
};
const snapshot = () => ({
  agents: db.agents,
  approvals: [],
  artifacts: [],
  browsers: [],
  computers: [],
  connectors: [],
  conversations: db.channels,
  memories: [],
  messages: [],
  people: [person("fern", "admin"), person("oak", "owner")],
  postgres: { methods: METHODS },
  routines: [],
  settings: { language: "en", onboarding: { done: true } },
  skills: db.skills,
  you: "fern",
});
const answers: Record<string, (params: never) => unknown> = {
  listSkills: () => structuredClone(db.skills),
  saveSkill,
  setChannelMembers: setMembers,
  snapshot,
  updateAgent: (params: Partial<Agent>) => {
    takes("desk");
    return { ...agentOf("desk"), ...params };
  },
};
const answerTo = ({ method, params }: Asked): object => {
  if (method !== "snapshot" && method !== "listSkills") {
    sent.push([method, params]);
    before();
  }
  try {
    return { result: answers[method]?.(params) };
  } catch (error) {
    return error instanceof NoAnswer
      ? { transport: 0 }
      : { error: error instanceof Error ? error.message : "" };
  }
};
port.postMessage = (asked) => {
  const reply = answerTo(asked);
  const answer = (): void => {
    port.onmessage({ data: { id: asked.id, ...reply } });
  };
  if (onTheWay?.of === asked.method) {
    onTheWay.late.push(answer);
  } else {
    queueMicrotask(answer);
  }
};

const { createRoot } = await import("react-dom/client");
const store = await import("../src/renderer/src/store");
const { discardEdits, editAgent, editsOf } =
  await import("../src/renderer/src/agent-edits");
const { setAgentAccess } = await import("../src/renderer/src/postgres-agents");
const { Dialogs } = await import("../src/renderer/src/components/Dialogs");
const { PostgresAgentPage } =
  await import("../src/renderer/src/components/PostgresAgentPage");

const at = document.querySelector<HTMLElement>("#root");
if (at === null) {
  throw new Error("no root");
}
let root = createRoot(at);
const text = (): string => at.textContent ?? "";
const settle = async (work: () => void): Promise<void> => {
  await act(async () => {
    work();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};
const button = (label: string, within: ParentNode = document): HTMLElement => {
  const found = [...within.querySelectorAll<HTMLElement>("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label
  );
  if (found === undefined) {
    throw new Error(`no button ${label}`);
  }
  return found;
};
const press = async (target: HTMLElement): Promise<void> => {
  await settle(() => {
    target.focus();
    target.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
};
const click = async (label: string): Promise<void> => {
  await press(button(label));
};
const switchOf = (name: string): HTMLElement => {
  const found = at.querySelector<HTMLElement>(
    `[role="switch"][aria-label="${name}"]`
  );
  if (found === null) {
    throw new Error(`no switch ${name}`);
  }
  return found;
};
const flip = async (name: string): Promise<void> => {
  await press(switchOf(name));
};
// Each switch on the page, by name, on or off.
const switches = (): Record<string, boolean> =>
  Object.fromEntries(
    [...at.querySelectorAll('[role="switch"]')].map((s) => [
      s.getAttribute("aria-label") ?? "",
      s.getAttribute("aria-checked") === "true",
    ])
  );
const why = (): string | null | undefined =>
  at.querySelector('.agent-page__save [role="alert"]')?.textContent;
const unsaved = (): boolean => at.querySelector(".agent-page__save") !== null;
const saidSaved = (): boolean =>
  store
    .getState()
    .toasts.some((t) => t.leaving !== true && t.text === L("ui.pages.saved"));
const save = async (): Promise<void> => {
  await click(L("ui.dialogs.save"));
};
const others = async (): Promise<void> => {
  await click(L("ui.agentPage.otherChannels"));
  await click(L("ui.agentPage.otherSkills"));
};
const hear = async (event: CoreEvent): Promise<void> => {
  await settle(() => {
    emit(event);
  });
};
const arrive = async (): Promise<void> => {
  const late = onTheWay?.late ?? [];
  onTheWay = undefined;
  await settle(() => {
    for (const answer of late) {
      answer();
    }
  });
};
// What someone else's change makes this page hear.
const skillNow = async (id: string, change: Partial<Skill>): Promise<void> => {
  db.skills = db.skills.map((k) =>
    k.id === id ? { ...k, updatedAt: k.updatedAt + 1, ...change } : k
  );
  await hear({ type: "skills_changed" });
};
const membersNow = async (id: string, members: string[]): Promise<void> => {
  await hear({ conversation: channel(id, members), type: "conversation" });
};
const as = async (role: Person["role"]): Promise<void> => {
  await hear({
    people: [person("fern", role), person("oak", "owner")],
    type: "people",
  });
};

const recipe = (id: string, agents: string[]) => ({
  expectedAt: 10,
  skill: {
    agents,
    body: `Steps of ${id}`,
    description: `When ${id}`,
    id,
    name: id,
  },
});

// Each switch, the call that saves it, and what it is turned to first.
const SENT = [
  ["#money", "setChannelMembers", true],
  ["#buying", "setChannelMembers", false],
  ["report", "saveSkill", true],
  ["shared", "saveSkill", false],
] as const;
// Whether the server has the agent there.
const has = (name: string): boolean =>
  name.startsWith("#")
    ? db.channels.some(
        (c) => `#${c.name}` === name && c.members.includes("desk")
      )
    : db.skills.some((k) => k.name === name && k.agents.includes("desk"));

describe("the channels and skills on an agent's page", () => {
  beforeAll(async () => {
    await store.start();
  });

  beforeEach(async () => {
    setLang("en");
    setServed({ postgres: { methods: METHODS } });
    setAgentAccess({ manage: true, service: "available" });
    db = start();
    lost = new Set();
    refused = new Map();
    unheard = new Set();
    before = nothing;
    onTheWay = undefined;
    for (const { id } of store.getState().toasts) {
      store.dismissToast(id);
    }
    delete focus.on;
    store.setTab("agent", "canais");
    await settle(() => {
      emit({ for: "fern", id: "mine", type: "conversation_removed" });
      for (const agent of db.agents) {
        emit({ agent, type: "agent" });
      }
      for (const conversation of db.channels) {
        emit({ conversation, type: "conversation" });
      }
    });
    await as("admin");
    root = createRoot(at);
    await settle(() => {
      root.render(
        <>
          <PostgresAgentPage id="desk" />
          <Dialogs />
        </>
      );
    });
    sent.length = 0;
  });

  afterEach(async () => {
    discardEdits("desk");
    await settle(() => {
      root.unmount();
    });
  });

  it("offers an administrator what the channel's window and the Skills page would", async () => {
    // The skill everyone has is not one agent's to lose.
    expect(switches()).toStrictEqual({
      "#buying": true,
      only: true,
      shared: true,
    });
    expect(text()).toContain(`greet${L("ui.docs.docAccess.allAgents")}`);
    await others();
    expect(switches()).toStrictEqual({
      "#buying": true,
      "#money": false,
      only: true,
      report: false,
      shared: true,
    });
    // The closed channel someone else looks after isn't offered.
    expect(text()).not.toContain("board");
  });

  it("gives and takes with the page's save, each skill whole and over the revision seen", async () => {
    await others();
    await flip("#money");
    await flip("#buying");
    await flip("report");
    await flip("shared");
    expect(sent).toStrictEqual([]);
    expect(unsaved()).toBeTruthy();
    await save();
    expect(sent).toStrictEqual([
      ["setChannelMembers", { add: ["desk"], id: "money" }],
      ["setChannelMembers", { id: "buying", remove: ["desk"] }],
      ["saveSkill", recipe("report", ["books", "desk"])],
      ["saveSkill", recipe("shared", ["books"])],
    ]);
    // Before the list is read again, the page shows what the server saved.
    expect(switches()).toStrictEqual({
      "#buying": false,
      "#money": true,
      only: true,
      report: true,
      shared: false,
    });
    expect(editsOf("desk")).toStrictEqual({});
    expect(unsaved()).toBeFalsy();
    expect(saidSaved()).toBeTruthy();
  });

  it("sends the agent's own fields apart from its channels and skills", async () => {
    await settle(() => {
      editAgent(agentOf("desk"), { "channel:buying": false, wiki: "read" });
    });
    await save();
    expect(sent).toStrictEqual([
      ["updateAgent", { id: "desk", wiki: "read" }],
      ["setChannelMembers", { id: "buying", remove: ["desk"] }],
    ]);
  });

  it("holds no edit of a switch turned back", async () => {
    await flip("#buying");
    await flip("#buying");
    expect(editsOf("desk")).toStrictEqual({});
    expect(unsaved()).toBeFalsy();
  });

  it("never opens a skill to every agent by taking its last one", async () => {
    expect(text()).toContain(L("ui.agentPage.onlyIt", { name: "Agent desk" }));
    await flip("only");
    expect(document.body.textContent).toContain(
      lastFollowerError("Agent desk", "only")
    );
    expect(switches().only).toBeTruthy();
    expect(editsOf("desk")).toStrictEqual({});
    const dialog = document.querySelector('[role="dialog"]') ?? document;
    await press(button(L("ui.agentPage.open", { place: "Skills" }), dialog));
    expect(store.getState().view).toStrictEqual({ id: "only", kind: "skills" });
    expect(sent).toStrictEqual([]);
  });

  it("counts an agent that was deleted as no one", async () => {
    await hear({
      agent: agentOf("gone", { archived: true, deleted: true }),
      type: "agent",
    });
    await skillNow("shared", { agents: ["gone", "desk"] });
    await flip("shared");
    expect(editsOf("desk")).toStrictEqual({});
    expect(document.body.textContent).toContain(
      lastFollowerError("Agent desk", "shared")
    );
    await click(L("ui.dialogs.cancel"));
    expect(switches().shared).toBeTruthy();
    expect(editsOf("desk")).toStrictEqual({});
  });

  it("keeps the last one when the others left after the switch was turned off", async () => {
    await flip("shared");
    await skillNow("shared", { agents: ["desk"] });
    await save();
    expect(sent).toStrictEqual([]);
    expect(why()).toBe(`shared: ${lastFollowerError("Agent desk", "shared")}`);
    expect(db.skills.find((k) => k.id === "shared")?.agents).toStrictEqual([
      "desk",
    ]);
  });

  it("leaves a skill alone once it was opened to every agent", async () => {
    await flip("shared");
    await skillNow("shared", { agents: [] });
    expect(unsaved()).toBeFalsy();
    expect(Object.keys(switches())).toStrictEqual(["#buying", "only"]);
  });

  it("refuses to save over what someone else changed, says so, and goes over theirs next", async () => {
    await others();
    await flip("report");
    // Another administrator's save gets to the server first.
    before = () => {
      before = nothing;
      db.skills = db.skills.map((k) =>
        k.id === "report" ? { ...k, body: "New steps", updatedAt: 20 } : k
      );
    };
    await save();
    expect(why()).toBe(`report: ${L("core.wiki.thisPageChangedSinceItWas")}`);
    expect(db.skills.find((k) => k.id === "report")).toMatchObject({
      agents: ["books"],
      body: "New steps",
    });
    // What was picked is still there to save again.
    expect(switches().report).toBeTruthy();
    await hear({ type: "skills_changed" });
    await save();
    expect(db.skills.find((k) => k.id === "report")).toMatchObject({
      agents: ["books", "desk"],
      body: "New steps",
    });
    expect(unsaved()).toBeFalsy();
  });

  it("keeps the agent someone else put in the channel after the switch", async () => {
    await others();
    await flip("#money");
    await membersNow("money", ["books", "third"]);
    await save();
    expect(sent).toStrictEqual([
      ["setChannelMembers", { add: ["desk"], id: "money" }],
    ]);
  });

  it("keeps the agent someone else put in the channel while the save was on its way", async () => {
    await others();
    await flip("#money");
    before = () => {
      db.channels = db.channels.map((c) =>
        c.id === "money" ? { ...c, members: ["books", "third"] } : c
      );
    };
    await save();
    expect(db.channels.find((c) => c.id === "money")?.members).toStrictEqual([
      "books",
      "third",
      "desk",
    ]);
  });

  it("drops what someone else already settled", async () => {
    await others();
    await flip("#money");
    await membersNow("money", ["books", "desk"]);
    expect(unsaved()).toBeFalsy();
    expect(switches()["#money"]).toBeTruthy();
    // And it doesn't come back when they change their mind.
    await membersNow("money", ["books"]);
    expect(switches()["#money"]).toBeFalsy();
    expect(unsaved()).toBeFalsy();
  });

  it("keeps a skill that wasn't there when its turn came, and doesn't say it was saved", async () => {
    await others();
    await settle(() => {
      editAgent(agentOf("desk"), { role: "Sales", "skill:report": true });
    });
    // Any change among the people takes the skills away until they are read again.
    hold("listSkills");
    before = () => {
      before = nothing;
      emit({ people: snapshot().people, type: "people" });
    };
    await save();
    expect(sent.map(([method]) => method)).toStrictEqual(["updateAgent"]);
    expect(saidSaved()).toBeFalsy();
    await arrive();
    expect(switches().report).toBeTruthy();
    expect(editsOf("desk")).toStrictEqual({ "skill:report": true });
    expect(unsaved()).toBeTruthy();
    await save();
    expect(db.skills.find((k) => k.id === "report")?.agents).toStrictEqual([
      "books",
      "desk",
    ]);
    expect(saidSaved()).toBeTruthy();
  });

  it("doesn't say it saved what this person may no longer change", async () => {
    await flip("shared");
    before = () => {
      emit({ people: [person("fern", "member")], type: "people" });
    };
    await settle(() => {
      editAgent(agentOf("desk"), { role: "Sales" });
    });
    await save();
    expect(sent.map(([method]) => method)).toStrictEqual(["updateAgent"]);
    expect(saidSaved()).toBeFalsy();
  });

  it("saves the others when one is refused, and names it", async () => {
    refused.set("buying", "Not yours to change");
    await others();
    await flip("#buying");
    await flip("report");
    await save();
    expect(why()).toBe("#buying: Not yours to change");
    expect(editsOf("desk")).toStrictEqual({ "channel:buying": false });
    expect(switches()).toMatchObject({ "#buying": false, report: true });
  });

  it("keeps what was picked when the network goes, and sends no more", async () => {
    lost.add("money");
    await others();
    await flip("#buying");
    await flip("#money");
    await flip("report");
    await save();
    expect(sent.map(([method]) => method)).toStrictEqual([
      "setChannelMembers",
      "setChannelMembers",
    ]);
    expect(why()).toBe(`#money: ${L("ui.rpc.noConfirmation")}`);
    expect(editsOf("desk")).toStrictEqual({
      "channel:money": true,
      "skill:report": true,
    });
    lost.clear();
    await save();
    expect(switches()).toMatchObject({ "#money": true, report: true });
    expect(editsOf("desk")).toStrictEqual({});
  });

  it("keeps the reason on screen when what it refused left the page", async () => {
    refused.set("buying", "Not yours to change");
    before = () => {
      emit({ for: "fern", id: "buying", type: "conversation_removed" });
    };
    await flip("#buying");
    await save();
    expect(switches()["#buying"]).toBeUndefined();
    expect(why()).toContain("Not yours to change");
    await click(L("ui.teams.discard"));
    expect(unsaved()).toBeFalsy();
  });

  it.each(SENT)(
    "keeps %s turned back while its save was on its way, and saves it next",
    async (name, method, on) => {
      await others();
      await flip(name);
      hold(method);
      await save();
      await flip(name);
      // The server still has what the switch says, and is about to change it.
      expect(switches()[name]).toBe(!on);
      expect(unsaved()).toBeTruthy();
      await arrive();
      expect(has(name)).toBe(on);
      expect(switches()[name]).toBe(!on);
      expect(text()).toContain(L("ui.agentPage.unsaved"));
      expect(saidSaved()).toBeFalsy();
      await save();
      expect(has(name)).toBe(!on);
      expect(switches()[name]).toBe(!on);
      expect(unsaved()).toBeFalsy();
      expect(saidSaved()).toBeTruthy();
    }
  );

  // The server says the skills changed before it answers the save.
  it.each(SENT.slice(2))(
    "keeps %s turned back when the list comes before the answer",
    async (name, method, on) => {
      await others();
      await flip(name);
      hold(method);
      await save();
      await flip(name);
      await hear({ type: "skills_changed" });
      expect(switches()[name]).toBe(!on);
      expect(unsaved()).toBeTruthy();
      await arrive();
      expect(switches()[name]).toBe(!on);
      expect(unsaved()).toBeTruthy();
      expect(saidSaved()).toBeFalsy();
      await save();
      expect(has(name)).toBe(!on);
      expect(unsaved()).toBeFalsy();
    }
  );

  it.each(SENT)(
    "is done with %s turned back when its save is refused, and says why",
    async (name, method, on) => {
      refused.set(name.replace("#", ""), "Not yours to change");
      await others();
      await flip(name);
      hold(method);
      await save();
      await flip(name);
      await arrive();
      expect(switches()[name]).toBe(!on);
      expect(editsOf("desk")).toStrictEqual({});
      expect(why()).toBe(`${name}: Not yours to change`);
      // Nothing is left to save, only the reason to read.
      await click(L("ui.teams.discard"));
      expect(why()).toBeUndefined();
      expect(unsaved()).toBeFalsy();
    }
  );

  it("doesn't bring an old reason back with a switch turned twice", async () => {
    refused.set("money", "Not yours to change");
    await others();
    await flip("#money");
    hold("setChannelMembers");
    await save();
    await flip("#money");
    await arrive();
    expect(why()).toBe("#money: Not yours to change");
    await flip("shared");
    expect(why()).toBeUndefined();
    await flip("shared");
    expect(why()).toBeUndefined();
    expect(unsaved()).toBeFalsy();
  });

  it.each(SENT)(
    "sends %s turned back again when no answer says whether it was saved",
    async (name, method, on) => {
      const id = name.replace("#", "");
      lost.add(id);
      await others();
      await flip(name);
      hold(method);
      await save();
      await flip(name);
      await arrive();
      expect(why()).toBe(`${name}: ${L("ui.rpc.noConfirmation")}`);
      expect(saidSaved()).toBeFalsy();
      expect(switches()[name]).toBe(!on);
      // Without the network it is still to save, and doesn't pass for saved.
      await save();
      expect(why()).toBe(`${name}: ${L("ui.rpc.noConfirmation")}`);
      lost.clear();
      await save();
      expect(sent.map(([asked]) => asked)).toStrictEqual([
        method,
        method,
        method,
      ]);
      expect(has(name)).toBe(!on);
      expect(editsOf("desk")).toStrictEqual({});
      expect(unsaved()).toBeFalsy();
      expect(saidSaved()).toBeTruthy();
    }
  );

  it.each(SENT.slice(0, 2))(
    "undoes the save of %s that the page never heard of",
    async (name, _method, on) => {
      unheard.add(name.replace("#", ""));
      await others();
      await flip(name);
      await save();
      expect(has(name)).toBe(on);
      expect(why()).toBe(`${name}: ${L("ui.rpc.noConfirmation")}`);
      await flip(name);
      expect(unsaved()).toBeTruthy();
      unheard.clear();
      await save();
      expect(has(name)).toBe(!on);
      expect(unsaved()).toBeFalsy();
    }
  );

  it.each(SENT.slice(2))(
    "keeps %s turned back until the page hears of the save it undoes",
    async (name, _method, on) => {
      unheard.add(name);
      await others();
      await flip(name);
      await save();
      await flip(name);
      unheard.clear();
      // Over the revision from before that save, so the server refuses it.
      await save();
      expect(why()).toBe(
        `${name}: ${L("core.wiki.thisPageChangedSinceItWas")}`
      );
      expect(has(name)).toBe(on);
      await hear({ type: "skills_changed" });
      expect(switches()[name]).toBe(!on);
      expect(unsaved()).toBeTruthy();
      await save();
      expect(has(name)).toBe(!on);
      expect(unsaved()).toBeFalsy();
      expect(saidSaved()).toBeTruthy();
    }
  );

  it("is done with a pick that got no answer once the page hears it was saved", async () => {
    lost.add("money");
    await others();
    await flip("#money");
    await save();
    expect(unsaved()).toBeTruthy();
    await membersNow("money", ["books", "desk"]);
    expect(editsOf("desk")).toStrictEqual({});
    expect(unsaved()).toBeFalsy();
    // And is an edit like any other from there on.
    await flip("#money");
    await flip("#money");
    expect(unsaved()).toBeFalsy();
  });

  it("is done with a pick turned back when someone else undid its save", async () => {
    await others();
    await flip("#money");
    hold("setChannelMembers");
    await save();
    await flip("#money");
    onTheWay?.late.splice(1, 0, () => {
      emit({ conversation: channel("money", ["books"]), type: "conversation" });
    });
    await arrive();
    expect(editsOf("desk")).toStrictEqual({});
    expect(unsaved()).toBeFalsy();
    // It doesn't come back when they change their mind.
    await membersNow("money", ["books", "desk"]);
    expect(switches()["#money"]).toBeTruthy();
    expect(unsaved()).toBeFalsy();
  });

  it("sends no channel or skill when the agent's own fields are refused", async () => {
    refused.set("desk", "Another agent has this name");
    await others();
    await settle(() => {
      editAgent(agentOf("desk"), { name: "Front" });
    });
    await flip("#money");
    await flip("report");
    await save();
    expect(sent.map(([method]) => method)).toStrictEqual(["updateAgent"]);
    expect(why()).toBe("Another agent has this name");
    expect(saidSaved()).toBeFalsy();
    expect(editsOf("desk")).toStrictEqual({
      "channel:money": true,
      name: "Front",
      "skill:report": true,
    });
  });

  it("says it stopped when the network goes halfway, and what was turned back is done", async () => {
    lost.add("desk");
    await others();
    await settle(() => {
      editAgent(agentOf("desk"), { name: "Front" });
    });
    await flip("#money");
    await flip("report");
    hold("updateAgent");
    await save();
    // None of the channels or skills had left.
    await flip("report");
    await arrive();
    expect(sent.map(([method]) => method)).toStrictEqual(["updateAgent"]);
    expect(why()).toBe(L("ui.rpc.noConfirmation"));
    expect(saidSaved()).toBeFalsy();
    expect(editsOf("desk")).toStrictEqual({
      "channel:money": true,
      name: "Front",
    });
  });

  it("never puts a late answer about a skill over a newer one", async () => {
    await others();
    await flip("report");
    hold("saveSkill");
    await save();
    await skillNow("report", { agents: ["books"], body: "New steps" });
    await arrive();
    expect(switches().report).toBeFalsy();
    expect(
      store.getState().skills.find((k) => k.id === "report")
    ).toMatchObject({ agents: ["books"], body: "New steps", updatedAt: 12 });
    // The next save goes over the newer one.
    await flip("report");
    await save();
    expect(why()).toBeUndefined();
    expect(db.skills.find((k) => k.id === "report")).toMatchObject({
      agents: ["books", "desk"],
      body: "New steps",
    });
  });

  it("takes the old reason off the screen when it is saved again", async () => {
    refused.set("buying", "Not yours to change");
    await flip("#buying");
    await save();
    expect(why()).toContain("Not yours to change");
    refused.clear();
    hold("setChannelMembers");
    await save();
    expect(why()).toBeUndefined();
    expect(text()).toContain(L("ui.pages.saving"));
    await arrive();
    expect(unsaved()).toBeFalsy();
    expect(saidSaved()).toBeTruthy();
  });

  it("offers a member who manages agents only the channels they look after", async () => {
    await as("member");
    await hear({
      conversation: channel("mine", ["books"], { createdBy: "fern" }),
      type: "conversation",
    });
    expect(switches()).toStrictEqual({});
    expect(text()).toContain("#buying");
    expect(text()).toContain("shared");
    expect(text()).not.toContain(L("ui.agentPage.otherSkills"));
    await click(L("ui.agentPage.otherChannels"));
    expect(switches()).toStrictEqual({ "#mine": false });
    // A channel they don't see leaves nothing behind, not even the way to it.
    await hear({ for: "fern", id: "mine", type: "conversation_removed" });
    expect(text()).not.toContain("mine");
    expect(text()).not.toContain(L("ui.agentPage.otherChannels"));
  });

  it("drops what this person may no longer change", async () => {
    await flip("shared");
    await as("member");
    expect(unsaved()).toBeFalsy();
    expect(switches()).toStrictEqual({});
  });

  it("puts an agent in test in no channel, and gives it only skills that name agents", async () => {
    await hear({ agent: agentOf("desk", { testing: true }), type: "agent" });
    await click(L("ui.agentPage.otherSkills"));
    expect(switches()).toStrictEqual({
      only: true,
      report: false,
      shared: true,
    });
    expect(text()).not.toContain("greet");
    expect(text()).not.toContain(L("ui.agentPage.otherChannels"));
  });

  it("changes nothing of an archived agent", async () => {
    await flip("shared");
    await hear({ agent: agentOf("desk", { archived: true }), type: "agent" });
    expect(switches()).toStrictEqual({});
    expect(text()).toContain("shared");
    expect(text()).not.toContain(L("ui.agentPage.otherSkills"));
    expect(unsaved()).toBeFalsy();
  });

  it("keeps the keyboard at the row that moved, and in the list when it went", async () => {
    await others();
    switchOf("#money").focus();
    await membersNow("money", ["books", "desk"]);
    expect(document.activeElement).toBe(switchOf("#money"));
    await hear({ for: "fern", id: "money", type: "conversation_removed" });
    expect(document.activeElement?.textContent).toBe("#buying");
  });

  it("gives the keyboard back when the list returns, unless they went on", async () => {
    switchOf("shared").focus();
    hold("listSkills");
    await as("admin");
    expect(document.activeElement).toBe(document.body);
    await arrive();
    expect(document.activeElement).toBe(switchOf("shared"));
    hold("listSkills");
    await as("admin");
    // To something out of the list, and then to nothing.
    button(L("ui.agentPage.open", { place: "Skills" })).focus();
    delete focus.on;
    await arrive();
    expect(document.activeElement).toBe(document.body);
  });
});
