// An agent's page on PostgreSQL
// (src/renderer/src/components/PostgresAgentPage.tsx): what surrounds the
// agent, only what its reader may see, and the way to each screen.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toAgent } from "../src/shared/agents";
import type { DocFolder, FolderAccess } from "../src/shared/docs";
import { L } from "../src/shared/lang";
import type { Method } from "../src/shared/rpc";
import type {
  Agent,
  Conversation,
  Person,
  Routine,
  Skill,
} from "../src/shared/types";
import { ALL_CHATS } from "../src/shared/whatsapp";
import { keepFocus } from "./helpers/keep-focus";

const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
keepFocus(window);
Object.assign(globalThis, {
  document,
  Element: window.Element,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  window,
});

const agentOf = (id: string, name: string): Agent =>
  toAgent(
    {
      createdAt: 1,
      handle: name.toLowerCase(),
      id,
      instructions: "",
      look: { color: "rose" },
      name,
      role: "Answers suppliers",
      updatedAt: 1,
      wiki: "read",
    },
    true
  );
const person = (id: string, more: Partial<Person> = {}): Person => ({
  about: "",
  id,
  name: `Person ${id}`,
  role: "member",
  ...more,
});
const picked = (agents: string[]): Person["access"] => ({
  agents,
  channels: [],
  mode: "picked",
  sectors: [],
});
const folder = (
  id: string,
  parentId: string | null,
  access: Partial<FolderAccess> | null
): DocFolder => ({
  access:
    access === null ? null : { agents: {}, people: {}, sectors: {}, ...access },
  createdAt: 1,
  createdBy: "person:owner",
  id,
  name: `Folder ${id}`,
  needsApproval: false,
  parentId,
  privateTo: null,
  rule: "",
});
const channel = (id: string, members: string[]): Conversation => ({
  createdAt: 1,
  id,
  kind: "channel",
  members,
  name: id,
  unread: 0,
});
const skill = (
  id: string,
  agents: string[],
  state: Skill["state"] = "active"
): Skill => ({
  agents,
  body: "",
  createdAt: 1,
  description: "",
  id,
  name: `Skill ${id}`,
  state,
  updatedAt: 1,
});
const routine = (id: string, agentId: string, enabled = true): Routine => ({
  agentId,
  conversationId: "buying",
  createdAt: 1,
  enabled,
  id,
  name: `Routine ${id}`,
  prompt: "",
  schedule: { days: [1], time: "09:00" },
});

const TALKS = ["post", "talk_to_agents"];
const answers: Record<string, object> = {
  connections: {
    callback: "",
    connections: [
      {
        access: [{ agentId: "a1", level: "write" }],
        id: "crm",
        name: "CRM",
        state: "ready",
      },
      {
        access: [{ agentId: "a1", level: "read" }],
        id: "mail",
        name: "Mail",
        state: "signin",
      },
      {
        access: [{ agentId: "a2", level: "write" }],
        id: "bank",
        name: "Bank",
        state: "ready",
      },
    ],
    signedIn: [],
  },
  docs: {
    can: {},
    dates: [],
    docs: [],
    folders: [
      folder("contracts", null, { agents: { a1: "read" } }),
      folder("signed", "contracts", null),
      folder("payroll", null, { agents: { a2: "read" } }),
      folder("shared", null, { allAgents: "read" }),
    ],
    forAll: [],
  },
  peopleAndRoles: {
    members: [],
    people: [
      { id: "owner", permissions: [...TALKS, "dm_agents", "manage_agents"] },
      { id: "all", permissions: TALKS },
      { id: "team", permissions: [...TALKS, "dm_agents"] },
      { id: "apart", permissions: [...TALKS, "dm_agents"] },
      { id: "quiet", permissions: ["post", "manage_agents"] },
    ],
    roles: [],
  },
  webSearch: { key: { checkedAt: 1, last4: "cdef", state: "ready" } },
  whatsappState: {
    numbers: [
      {
        access: [
          { agentId: "a1", chat: "c1", level: "read", send: "ask" },
          { agentId: "a1", chat: "c2", level: "read", send: "ask" },
        ],
        chats: [{ id: "c1", name: "A private contact" }],
        id: "sales",
        name: "Sales",
      },
      { access: [], chats: [], id: "other", name: "Other number" },
      {
        access: [
          { agentId: "a1", chat: ALL_CHATS, level: "read", send: "ask" },
        ],
        chats: [],
        id: "support",
        name: "Support",
      },
    ],
  },
};
const METHODS = [
  "updateAgent",
  "releaseAgent",
  "wiki",
  "docs",
  "listSkills",
  "saveSkill",
  "listRoutines",
  "peopleAndRoles",
  "connections",
  "webSearch",
  "whatsappState",
] satisfies Method[];

let asked: string[] = [];
let released: unknown[] = [];
let broken = new Set<string>();
// What the server is still working on, until the test lets each one go.
let slow = new Set<string>();
let held: { go: () => void; method: string }[] = [];
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: (request: {
    id: number;
    method: string;
    params: unknown;
  }): void => {
    asked.push(request.method);
    if (request.method === "releaseAgent") {
      released.push(request.params);
    }
    // Each answer is a new one, as over a socket.
    const go = (): void => {
      const answer = broken.has(request.method)
        ? { error: "no" }
        : { result: structuredClone(answers[request.method] ?? {}) };
      queueMicrotask(() => {
        port.onmessage({ data: { id: request.id, ...answer } });
      });
    };
    if (slow.has(request.method)) {
      held.push({ go, method: request.method });
    } else {
      go();
    }
  },
};
const arrive = (): void => {
  const event = new window.Event("message");
  Object.assign(event, { data: "core:port", ports: [port], source: window });
  window.dispatchEvent(event);
};
Object.assign(window, { tucano: { connect: arrive } });

let you = "owner";
let docsRev = 0;
let connectionsRev = 0;
let desk: Partial<Agent> = {};
const navigate = vi.fn<(view: object) => void>();
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original();
  const people = [
    person("owner", { role: "owner" }),
    person("all"),
    person("team", { access: picked([]), sees: picked(["a1"]) }),
    person("apart", { access: picked(["a2"]) }),
    person("quiet"),
  ];
  return {
    ...real,
    navigate,
    useStore: (select) =>
      select({
        ...real.getState(),
        agents: [{ ...agentOf("a1", "Desk"), ...desk }, agentOf("a2", "Books")],
        conversations: [
          channel("buying", ["a1"]),
          channel("money", ["a2"]),
          { ...channel("closed", ["a1"]), archived: true },
        ],
        connectionsRev,
        docsRev,
        people,
        routines: [
          routine("week", "a1"),
          routine("paused", "a1", false),
          routine("books", "a2"),
        ],
        skills: [
          skill("everyone", []),
          skill("mine", ["a1"]),
          skill("theirs", ["a2"]),
          skill("old", ["a1"], "archived"),
        ],
        you,
      }),
  };
});

const { createRoot } = await import("react-dom/client");
const { AgentInTest } =
  await import("../src/renderer/src/components/AgentTest");
const { PostgresAgentPage } =
  await import("../src/renderer/src/components/PostgresAgentPage");
const { setAgentAccess } = await import("../src/renderer/src/postgres-agents");
const { connect } = await import("../src/renderer/src/rpc");
const { setServed } = await import("../src/renderer/src/served");
const { setTab } = await import("../src/renderer/src/store");
const { discardEdits, editsOf, editsSaved, savingEdits } =
  await import("../src/renderer/src/agent-edits");

const rowsOf = (title: string): (string | null)[] | undefined => {
  const card = [...document.querySelectorAll(".agent-page > *")].find(
    (c) => c.querySelector("h2, h3")?.textContent === title
  );
  return card === undefined
    ? undefined
    : [...card.querySelectorAll(".table__row, li")].map((r) => r.textContent);
};
const click = async (text: string): Promise<void> => {
  const target = [...document.querySelectorAll("button")].find((b) =>
    b.textContent?.includes(text)
  );
  if (target === undefined) {
    throw new Error(`no button ${text}`);
  }
  await act(async () => {
    target.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};

const text = (): string => document.body.textContent ?? "";
const top = (): (string | null)[] =>
  [...document.querySelectorAll(".agent-hero input")].map((i) =>
    i.getAttribute("value")
  );
// The buttons that lead to people and roles.
const ways = (): string[] =>
  [...document.querySelectorAll("[aria-label]")]
    .map((b) => b.getAttribute("aria-label") ?? "")
    .filter((n) => n.includes(L("ui.peopleRoles.title")));
const tabs = (): (string | null)[] =>
  [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
const web = (): Element | null =>
  document.querySelector(
    `[role="switch"][aria-label="${L("ui.agentPage.readWeb")}"]`
  );
const search = (): HTMLButtonElement | null =>
  document.querySelector(
    `[role="switch"][aria-label="${L("ui.agentPage.searchWeb")}"]`
  );
// On or off, and whether it is locked.
const searchIs = (): (boolean | string | null | undefined)[] => [
  search()?.getAttribute("aria-checked"),
  search()?.disabled,
];
const keyIs = (state: string | null): void => {
  answers.webSearch = {
    key: state === null ? null : { checkedAt: 1, last4: "cdef", state },
  };
  connectionsRev += 1;
};
const why = (): string =>
  document.querySelector(`[id="${search()?.getAttribute("aria-describedby")}"]`)
    ?.textContent ?? "";
const flip = async (of: Element | null): Promise<void> => {
  await act(async () => {
    of?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};
// The notice over its conversation, as someone who manages agents or not.
const over = async (
  root: Root,
  more: Partial<Agent>,
  manage = true
): Promise<void> => {
  setAgentAccess({ manage, service: "available" });
  await act(async () => {
    root.render(<AgentInTest agent={{ ...agentOf("a1", "Desk"), ...more }} />);
    await Promise.resolve();
  });
};

const came = (names: string): string => L("ui.agentPage.loaded", { names });
const pass = async (ms = 0): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
const letGo = async (method: string): Promise<void> => {
  const going = held.filter((h) => h.method === method);
  held = held.filter((h) => h.method !== method);
  expect(going).not.toHaveLength(0);
  for (const { go } of going) {
    go();
  }
  await pass();
};
const again = (): HTMLButtonElement => {
  const button = document.querySelector<HTMLButtonElement>(
    '[role="alert"] button'
  );
  if (button === null) {
    throw new Error("Nothing asks again");
  }
  return button;
};
// What a screen reader says as the page changes: the whole text of the one region that was there before, each time
// it changes. A text that comes in with a region of its own may go unheard.
const listen = (): string[] => {
  const [region, ...others] = document.querySelectorAll('[role="status"]');
  if (region === undefined || others.length > 0) {
    throw new Error("The page has not one voice");
  }
  const heard: string[] = [];
  new window.MutationObserver(() => {
    if (region.isConnected && region.textContent !== "") {
      heard.push(region.textContent);
    }
  }).observe(region, {
    characterData: true,
    childList: true,
    subtree: true,
  });
  return heard;
};

describe("an agent's page", () => {
  let root: Root;
  const open = async (tab = "perfil", id = "a1"): Promise<void> => {
    setTab("agent", tab);
    await act(async () => {
      root.render(<PostgresAgentPage id={id} />);
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    });
  };

  // The page without waiting for the time that goes by, which the test holds.
  const show = async (tab = "ferramentas"): Promise<void> => {
    setTab("agent", tab);
    await act(async () => {
      root.render(<PostgresAgentPage id="a1" />);
      await Promise.resolve();
    });
    await pass();
  };
  beforeEach(async () => {
    asked = [];
    released = [];
    broken = new Set();
    slow = new Set();
    held = [];
    you = "owner";
    desk = {};
    keyIs("ready");
    docsRev += 1;
    navigate.mockClear();
    setServed({ postgres: { methods: METHODS } });
    await connect(vi.fn<() => void>());
    setAgentAccess({ manage: true, service: "available" });
    const at = document.querySelector("#root");
    if (at === null) {
      throw new Error("no root");
    }
    root = createRoot(at);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    setServed({});
  });

  it("shows an administrator only what belongs to this agent", async () => {
    await open();
    expect(top()).toStrictEqual(["Desk", "Answers suppliers", "desk"]);

    await open("pessoas");
    expect(rowsOf(L("ui.peopleRoles.people"))).toStrictEqual([
      expect.stringContaining("Person owner"),
      expect.stringMatching(
        new RegExp(`Person all.*${L("ui.agentPage.channelsOnly")}`, "u")
      ),
      expect.stringContaining("Person team"),
    ]);

    await open("ferramentas");
    expect(rowsOf(L("ui.connections.title"))).toStrictEqual([
      `CRM${L("ui.connections.levelWrite")}`,
      `Mail${L("ui.connections.levelRead")} · ${L("ui.agentPage.stopped")}`,
    ]);
    expect(rowsOf("WhatsApp")).toStrictEqual([
      `Sales${L("ui.agentPage.conversations", { count: 2 })}`,
      `Support${L("ui.whatsAppParts.everyConversation")}`,
    ]);
    expect(rowsOf(L("ui.hubs.documents"))).toStrictEqual([
      "Folder contracts",
      "Folder shared",
    ]);
    expect(text()).not.toContain("A private contact");

    await open("canais");
    expect(rowsOf("Skills")).toStrictEqual([
      `Skill everyone${L("ui.docs.docAccess.allAgents")}`,
      `Skill mine${L("ui.agentPage.onlyIt", { name: "Desk" })}`,
    ]);
    expect(rowsOf(L("ui.agentCard.channels"))).toStrictEqual(["#buying"]);
    expect(rowsOf(L("ui.hubs.routines"))).toStrictEqual([
      expect.stringMatching(/^Routine week.*09:00/u),
      `Routine paused${L("ui.agentPage.off")}`,
    ]);
  });

  it("turns the web on for the owner to save, and offers it to no one below an administrator", async () => {
    await open("ferramentas");
    expect(text()).toContain(L("ui.agentPage.webLead"));
    expect(web()?.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      web()?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(web()?.getAttribute("aria-checked")).toBe("true");
    // Nothing goes to the server before it is saved, and only what changed does.
    expect(asked).not.toContain("updateAgent");
    expect(editsOf("a1")).toStrictEqual({ web: true });
    discardEdits("a1");

    you = "all";
    await open("ferramentas");
    expect(web()).toBeNull();
    expect(text()).not.toContain(L("ui.agentPage.web"));
  });

  it("lets the agent search only once it opens pages and there is a key, and says why not", async () => {
    const place = L("ui.peopleRoles.title");
    const reading = L("ui.agentPage.searchNeedsWeb", {
      option: L("ui.agentPage.readWeb"),
    });
    await open("ferramentas");
    expect(searchIs()).toStrictEqual(["false", true]);
    expect(why()).toContain(reading);
    // Said before anyone turns it on, and always.
    expect(why()).toContain(
      L("ui.agentPage.searchLead", {
        option: L("ui.postgresAgents.searchWeb"),
        service: "Exa",
      })
    );
    await flip(web());
    expect(searchIs()).toStrictEqual(["false", false]);
    await flip(search());
    expect(searchIs()).toStrictEqual(["true", false]);
    expect(editsOf("a1")).toStrictEqual({ web: true, webSearch: true });
    // It goes with the pages, or the server would refuse what is left.
    await flip(web());
    expect(searchIs()).toStrictEqual(["false", true]);
    expect(editsOf("a1")).toStrictEqual({});

    // What someone else changes meanwhile shows here.
    keyIs(null);
    desk = { web: true };
    await open("ferramentas");
    expect(searchIs()).toStrictEqual(["false", true]);
    expect(why()).toContain(L("ui.agentPage.searchNeedsKey", { place }));
    expect(why()).not.toContain(reading);
    // Nor with one that stopped working, but what is on can be turned off.
    for (const state of ["review", "unreadable"] as const) {
      keyIs(state);
      desk = { web: true };
      // oxlint-disable-next-line eslint/no-await-in-loop -- one page after the other
      await open("ferramentas");
      expect(searchIs()).toStrictEqual(["false", true]);
      expect(why()).toContain(L("ui.agentPage.searchKeyStopped", { place }));
      desk = { web: true, webSearch: true };
      // oxlint-disable-next-line eslint/no-await-in-loop -- one page after the other
      await open("ferramentas");
      expect(searchIs()).toStrictEqual(["true", false]);
    }
  });

  it("leaves no search to save without the pages, whatever a save on its way holds", async () => {
    desk = { web: true, webSearch: true };
    await open("ferramentas");
    await flip(search());
    const sent = editsOf("a1");
    expect(sent).toStrictEqual({ webSearch: false });
    savingEdits("a1", sent);
    await flip(search());
    await flip(web());
    expect(editsOf("a1")).toStrictEqual({ web: false, webSearch: false });
    expect(searchIs()).toStrictEqual(["false", true]);
    editsSaved({ ...agentOf("a1", "Desk"), ...desk }, sent);
    discardEdits("a1");
  });

  it("keeps the search locked while nobody knows of a key, and lets one already on be turned off", async () => {
    desk = { web: true };
    broken = new Set(["webSearch"]);
    await open("ferramentas");
    expect(searchIs()).toStrictEqual(["false", true]);
    expect(why()).toContain(L("ui.agentPage.couldntLoad"));
    broken = new Set();
    await click(L("ui.peopleRoles.tryAgain"));
    await open("ferramentas");
    expect(searchIs()).toStrictEqual(["false", false]);

    keyIs(null);
    desk = { web: true, webSearch: true };
    await open("ferramentas");
    expect(searchIs()).toStrictEqual(["true", false]);
    await flip(search());
    expect(editsOf("a1")).toStrictEqual({ webSearch: false });
    expect(searchIs()).toStrictEqual(["false", true]);
    discardEdits("a1");
    // Saved with the pages off, the server turns it off too.
    await flip(web());
    expect(editsOf("a1")).toStrictEqual({ web: false });
    expect(searchIs()).toStrictEqual(["false", true]);
    discardEdits("a1");
  });

  it("asks of the search nothing for who is below an administrator, and says how an archived agent was", async () => {
    you = "quiet";
    await open("ferramentas");
    expect(search()).toBeNull();
    expect(asked).not.toContain("webSearch");
    you = "owner";
    desk = { archived: true, web: true, webSearch: true };
    await open("ferramentas");
    expect(search()).toBeNull();
    expect(text()).toContain(L("ui.agentPage.searchesWeb"));
  });

  it("opens the screen of each thing", async () => {
    await open("ferramentas");
    await click("Folder contracts");
    await click("CRM");
    await open("canais");
    await click("Skill mine");
    await click("#buying");
    await click("Routine week");

    expect(navigate.mock.calls.map(([view]) => view)).toStrictEqual([
      { folder: "contracts", kind: "documents" },
      { kind: "people" },
      { id: "mine", kind: "skills" },
      { id: "buying", kind: "conversation" },
      { agent: "a1", kind: "routines" },
    ]);
  });

  it("names each way to people and roles by its card", async () => {
    await open("ferramentas");
    const names = ways();
    await open("pessoas");
    names.push(...ways());

    expect(names).toHaveLength(3);
    expect(new Set(names).size).toBe(3);
  });

  it("asks nothing of the administrators' for a member who manages agents", async () => {
    you = "all";
    await open("ferramentas");

    expect(asked).toStrictEqual(["docs"]);
    expect(rowsOf(L("ui.connections.title"))).toBeUndefined();
    expect(rowsOf("WhatsApp")).toBeUndefined();
    expect(text()).toContain(L("ui.agentPage.onlySeenMember"));

    // No tab of people, even when it is the one left open on another agent.
    await open("pessoas");
    expect(tabs()).not.toContain(L("ui.peopleRoles.people"));
    expect(document.querySelector("textarea")).not.toBeNull();
    expect(asked).toStrictEqual(["docs"]);

    await open("canais");
    expect(rowsOf(L("ui.agentCard.channels"))).toStrictEqual(["#buying"]);
  });

  it("says nobody can call an archived agent, and names no one", async () => {
    desk = { archived: true, wiki: "none" };
    await open("pessoas");

    expect(asked).not.toContain("peopleAndRoles");
    expect(text()).toContain(L("ui.agentPage.archivedPeople"));
    expect(text()).not.toContain("Person all");
    expect(text()).not.toContain(L("ui.agentCard.message"));

    await open("ferramentas");
    expect(text()).toContain(L("ui.agentPage.noWiki"));
    expect(text()).toContain(L("ui.agentPage.noWeb"));
    expect(document.querySelector('[role="switch"]')).toBeNull();
  });

  it("names only who manages agents while it is in test, and releases it", async () => {
    desk = { testing: true };
    await open("pessoas");

    expect(document.querySelector(".agent-hero")?.textContent).toContain(
      L("ui.agentTest.badge")
    );
    // Managing agents is enough to see it, and it answers in no channel.
    expect(rowsOf(L("ui.peopleRoles.people"))).toStrictEqual([
      expect.stringMatching(/Person owner$/u),
      expect.stringMatching(/Person quiet$/u),
    ]);
    await click(L("ui.agentTest.release"));
    expect(released).toStrictEqual([{ id: "a1" }]);
  });

  it("lists only the folders and skills that name it while it is in test", async () => {
    desk = { testing: true };
    await open("ferramentas");
    expect(rowsOf(L("ui.hubs.documents"))).toStrictEqual(["Folder contracts"]);
    await open("canais");
    expect(rowsOf("Skills")).toStrictEqual([
      `Skill mine${L("ui.agentPage.onlyIt", { name: "Desk" })}`,
    ]);
  });

  it("offers the release over its conversation, only to who manages agents", async () => {
    await over(root, {});
    expect(text()).not.toContain(L("ui.agentTest.badge"));
    await over(root, { archived: true, testing: true });
    expect(text()).not.toContain(L("ui.agentTest.release"));
    await over(root, { testing: true }, false);
    expect(text()).not.toContain(L("ui.agentTest.release"));
    await over(root, { testing: true });
    expect(text()).toContain(L("ui.agentTest.banner", { name: "Desk" }));
    expect(text()).toContain(L("ui.agentTest.openToAll"));
    await click(L("ui.agentTest.release"));
    expect(released).toStrictEqual([{ id: "a1" }]);
  });

  it("says when a part didn't load, and asks for it again", async () => {
    broken = new Set(["connections"]);
    await open("ferramentas");

    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      L("ui.agentPage.couldntLoad")
    );

    broken = new Set();
    await click(L("ui.peopleRoles.tryAgain"));
    await open("ferramentas");

    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(rowsOf(L("ui.connections.title"))).toHaveLength(2);
  });

  describe("to a screen reader and a keyboard", () => {
    const SERVICES = L("ui.connections.title");
    const DOCUMENTS = L("ui.hubs.documents");
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("says once that it is loading, and in one sentence which lists came", async () => {
      slow = new Set(["connections", "docs", "whatsappState"]);
      await show("perfil");
      const heard = listen();
      await show();
      expect(heard).toStrictEqual([L("ui.workspaceManager.loading")]);

      await letGo("connections");
      await pass(400);
      await letGo("whatsappState");
      expect(rowsOf(SERVICES)).toHaveLength(2);
      await pass(1000);
      expect(heard.slice(1)).toStrictEqual([came(`${SERVICES} e WhatsApp`)]);

      // A slow one holds none of the others back, and comes alone.
      await letGo("docs");
      await pass(1000);
      expect(heard.slice(2)).toStrictEqual([came(DOCUMENTS)]);
    });

    it("says that it is loading no more than once, whatever fails meanwhile", async () => {
      slow = new Set(["docs"]);
      await show();
      const heard = listen();
      await pass(1000);
      expect(heard).toStrictEqual([came(`${SERVICES} e WhatsApp`)]);

      broken = new Set(["connections"]);
      connectionsRev += 1;
      await show();
      expect(again().isConnected).toBeTruthy();
      await letGo("docs");
      await pass(1000);
      expect(heard.slice(1)).toStrictEqual([came(DOCUMENTS)]);
    });

    it("says nothing when a new read brings the same", async () => {
      await show();
      await pass(1000);
      const heard = listen();
      asked = [];
      connectionsRev += 1;
      docsRev += 1;
      await show();
      await pass(1000);

      expect(asked).toStrictEqual(
        expect.arrayContaining(["connections", "docs"])
      );
      expect(heard).toStrictEqual([]);
    });

    it("says a failure at once, and the list when it comes after all", async () => {
      await show();
      await pass(1000);
      const heard = listen();
      broken = new Set(["connections"]);
      connectionsRev += 1;
      await show();
      expect(again().parentElement?.textContent).toBe(
        `${L("ui.agentPage.couldntLoad")} ${L("ui.peopleRoles.tryAgain")}`
      );
      await pass(1000);
      expect(heard).toStrictEqual([]);

      broken = new Set();
      await click(L("ui.peopleRoles.tryAgain"));
      await pass(1000);
      expect(heard).toStrictEqual([came(SERVICES)]);

      // The same words, for a list that left and came once more.
      broken = new Set(["connections"]);
      connectionsRev += 1;
      await show();
      broken = new Set();
      await click(L("ui.peopleRoles.tryAgain"));
      await pass(1000);
      expect(heard).toStrictEqual([came(SERVICES), came(SERVICES)]);
    });

    it("keeps the keyboard at the list that came in place of the button", async () => {
      broken = new Set(["connections"]);
      await show();
      again().focus();
      slow = new Set(["connections"]);
      const button = again();
      await click(L("ui.peopleRoles.tryAgain"));
      expect(document.activeElement).toBe(button);

      // It failed again.
      await letGo("connections");
      expect(document.activeElement).toBe(button);

      await click(L("ui.peopleRoles.tryAgain"));
      broken = new Set();
      await letGo("connections");
      const list = document.activeElement;
      expect(list?.getAttribute("aria-label")).toBe(SERVICES);
      expect(list?.getAttribute("tabindex")).toBe("-1");
      expect(list?.querySelectorAll(".table__row")).toHaveLength(2);
    });

    it("leaves the keyboard where it went meanwhile", async () => {
      broken = new Set(["connections"]);
      await show();
      again().focus();
      slow = new Set(["connections"]);
      await click(L("ui.peopleRoles.tryAgain"));
      const other = document.querySelector<HTMLElement>('[role="tab"]');
      other?.focus();
      broken = new Set();
      await letGo("connections");

      expect(rowsOf(SERVICES)).toHaveLength(2);
      expect(document.activeElement).toBe(other);
    });

    it("keeps the keyboard at the search when its key is read after all", async () => {
      desk = { web: true };
      broken = new Set(["webSearch"]);
      await show();
      again().focus();
      broken = new Set();
      await click(L("ui.peopleRoles.tryAgain"));
      await pass();

      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect(document.activeElement?.getAttribute("aria-label")).toBe(
        L("ui.agentPage.searchWeb")
      );
      expect(document.activeElement?.textContent).toBe(why());
      // A name on what describes the switch would be read in place of the text.
      const described = search()?.getAttribute("aria-describedby");
      expect(
        document
          .querySelector(`[id="${described}"]`)
          ?.getAttribute("aria-label")
      ).toBeNull();
    });
  });

  it("closes when its reader no longer manages agents, or it is gone", async () => {
    await open();
    await act(async () => {
      setAgentAccess({ manage: false, service: "available" });
      await Promise.resolve();
    });

    expect(document.querySelector(".agent-page")).toBeNull();
    expect(document.body.textContent).toContain(L("ui.agentPage.gone"));

    setAgentAccess({ manage: true, service: "available" });
    await open("perfil", "gone");

    expect(document.body.textContent).toContain(L("ui.agentPage.gone"));
  });
});
