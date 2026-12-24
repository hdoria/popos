// Pausing every agent, on the page (docs/postgres-agents.md#pausing-every-agent):
// who is offered it, what is asked of the server, and what the sidebar, an
// agent's conversation and a channel say while it lasts. Nothing changes on the
// page before the server's news. The real store and components over a server of
// the test's own.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import { toAgent } from "../src/shared/agents";
import type { AgentReplyView } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type { Conversation, Role } from "../src/shared/types";

const noop = (): void => {};
const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
// Nothing here has a size to watch.
class Unwatched {
  readonly disconnect = noop;
  readonly observe = noop;
  readonly unobserve = noop;
}
Object.assign(document, { oninput: null });
Object.assign(window, {
  innerHeight: 800,
  innerWidth: 1200,
  tucano: { onNavigate() {}, viewing() {} },
});
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  ResizeObserver: Unwatched,
  cancelAnimationFrame: clearTimeout,
  document,
  localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
  matchMedia: () => ({
    addEventListener() {},
    matches: false,
    removeEventListener() {},
  }),
  requestAnimationFrame: (draw: FrameRequestCallback) => setTimeout(draw, 0, 0),
  window,
});

// The server, as the page reaches it: what each method answers, and every call.
type Answers = {
  [M in Method]?: () => Result<M>;
};
let answers: Answers = {};
const calls: [Method, unknown][] = [];
async function fakeCall<M extends Method>(
  method: M,
  ...[p]: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  calls.push([method, p]);
  const answer: Answers[M] = answers[method];
  if (answer === undefined) {
    throw new Error(`Nothing answers ${method}`);
  }
  return await Promise.resolve(answer());
}
let emit: (event: CoreEvent) => void = noop;
vi.mock(import("../src/renderer/src/rpc"), () => ({
  call: fakeCall,
  connect: async (apply: typeof emit) => {
    emit = apply;
    await Promise.resolve();
  },
  disconnect() {},
}));
vi.mock(import("../src/renderer/src/components/Update"), () => ({
  UpdateNote: () => null,
}));
vi.mock(import("../src/renderer/src/components/Feedback"), () => ({
  openFeedback: async () => {
    await Promise.resolve();
  },
  SurveyLine: () => null,
}));

const { createRoot } = await import("react-dom/client");
const { Sidebar } = await import("../src/renderer/src/components/Sidebar");
const { ConversationView } =
  await import("../src/renderer/src/components/Conversation");
const { setServed } = await import("../src/renderer/src/served");
const store = await import("../src/renderer/src/store");

const METHODS: Method[] = [
  "agentReplies",
  "cancelAgentReply",
  "docs",
  "markRead",
  "openDm",
  "pauseAgents",
  "retryAgentReply",
  "sendMessage",
];
const agent = toAgent(
  {
    createdAt: 1,
    handle: "desk",
    id: "desk",
    instructions: "",
    name: "Desk",
    updatedAt: 1,
    wiki: "none",
  },
  false
);
const dm: Conversation = {
  id: "dm",
  kind: "dm",
  members: [agent.id],
  name: agent.id,
  owner: "me",
  threads: true,
};
const room: Conversation = {
  id: "room",
  kind: "channel",
  members: [agent.id],
  name: "planning",
};
const stopped = (conversationId: string): AgentReplyView => ({
  agentId: agent.id,
  conversationId,
  createdAt: 1,
  id: "r1",
  requestId: "asked",
  status: "cancelled",
});

let root: Root;
let replies: AgentReplyView[] = [];
beforeEach(() => {
  const mount = document.querySelector("#root");
  if (mount === null) {
    throw new Error("No page");
  }
  root = createRoot(mount);
  replies = [];
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    await Promise.resolve();
  });
  setServed({});
});

async function show(
  o: {
    at?: Conversation;
    methods?: Method[];
    paused?: boolean;
    postgres?: boolean;
    role?: Role;
  } = {}
): Promise<void> {
  const snapshot = postgresSnapshot(
    {
      agents: [agent],
      boardReplies: [],
      conversations: [dm, room],
      former: [],
      managesAgents: false,
      messages: [],
      pendingDms: [],
      people: [
        {
          about: "",
          id: "me",
          name: "Ana",
          role: o.role ?? "owner",
        },
      ],
      you: "me",
    },
    {
      agents: { manage: false, service: "available" },
      installation: "Team",
      methods: o.methods ?? METHODS,
      name: "Ana",
      prefs: { language: "en" },
    }
  );
  if (o.paused === true) {
    snapshot.settings.paused = true;
  }
  if (o.postgres === false) {
    delete snapshot.postgres;
  }
  calls.length = 0;
  answers = {
    agentReplies: () => replies,
    markRead: noop,
    pauseAgents: noop,
    sendMessage: noop,
    snapshot: () => snapshot,
    threadMessages: () => [],
    updateSettings: noop,
  };
  await store.start();
  await act(async () => {
    root.render(
      <>
        <Sidebar />
        <ConversationView id={(o.at ?? dm).id} />
      </>
    );
    await Promise.resolve();
  });
}
const click = async (el: Element | null | undefined): Promise<void> => {
  if (el === null || el === undefined) {
    throw new Error("Nothing to click");
  }
  await act(async () => {
    el.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const news = async (event: CoreEvent): Promise<void> => {
  await act(async () => {
    emit(event);
    await Promise.resolve();
  });
};
// The menu's words, with the menu open.
const menu = async (): Promise<Element[]> => {
  if (document.querySelector('[role="menu"]') === null) {
    await click(document.querySelector(".workspace-picker__button"));
  }
  return [...document.querySelectorAll('[role="menuitem"]')];
};
const item = async (key: string): Promise<Element | undefined> => {
  const items = await menu();
  return items.find((b) => b.textContent.trim() === L(key));
};
const asked = () =>
  calls.filter(([m]) => m === "pauseAgents" || m === "updateSettings");
const banner = (): HTMLButtonElement | null =>
  document.querySelector<HTMLButtonElement>(".paused-banner");
const status = (): string =>
  document.querySelector(".agent-status")?.textContent ?? "";
const again = () =>
  [...document.querySelectorAll("button")].filter(
    (b) => b.textContent.trim() === L("ui.conversation.tryAgain")
  );
const box = () => document.querySelector('input[name="sharePersonalDocs"]');

test.each(["owner", "admin"] as const)(
  "%s pauses from the menu and resumes from the sidebar, once the server says so",
  async (role) => {
    await show({ role });
    expect(banner()).toBeNull();
    const pause = await item("ui.workspaces.pauseAllAgents");
    expect(pause?.getAttribute("title")).toBe(
      L("ui.workspaces.pauseAllAgentsHint")
    );
    await click(pause);
    expect(asked()).toStrictEqual([["pauseAgents", { paused: true }]]);
    expect(banner()).toBeNull();

    await news({ paused: true, type: "agents_paused" });
    expect(banner()?.disabled).toBeFalsy();
    await expect(item("ui.workspaces.resumeAgents")).resolves.toBeDefined();
    await click(banner());
    expect(asked().at(-1)).toStrictEqual(["pauseAgents", { paused: false }]);
    expect(banner()).not.toBeNull();
    await news({ paused: false, type: "agents_paused" });
    expect(banner()).toBeNull();
  }
);

test("a member sees the pause and cannot change it", async () => {
  await show({ paused: true, role: "member" });
  expect(banner()?.disabled).toBeTruthy();
  await expect(item("ui.workspaces.resumeAgents")).resolves.toBeUndefined();
  await news({ paused: false, type: "agents_paused" });
  await expect(item("ui.workspaces.pauseAllAgents")).resolves.toBeUndefined();
});

test("a server that does not take the method has no such item", async () => {
  await show({ methods: METHODS.filter((m) => m !== "pauseAgents") });
  await expect(item("ui.workspaces.pauseAllAgents")).resolves.toBeUndefined();
  await expect(item("ui.workspaces.pauseTheTeam")).resolves.toBeUndefined();
});

test("a person's own setting changes neither the pause nor the installation's picture", async () => {
  await show({ paused: true });
  const picture = "data:image/webp;base64,UklGRhoAAABXRUJQ";
  await news({ picture, type: "workspace_picture" });
  const { paused: _, workspacePicture: __, ...own } = store.getState().settings;
  await news({ settings: { ...own, theme: "dark" }, type: "settings" });
  expect(store.getState().settings).toMatchObject({
    paused: true,
    theme: "dark",
    workspacePicture: picture,
  });
});

test("an agent's conversation says no reply will come, and offers the stopped one again on resuming", async () => {
  replies = [stopped(dm.id)];
  await show({ paused: true });
  expect(status()).toBe(L("ui.postgresAgents.pausedDm", { name: "Desk" }));
  expect(again()).toHaveLength(0);
  await news({ paused: false, type: "agents_paused" });
  expect(status()).not.toContain(
    L("ui.postgresAgents.pausedDm", { name: "Desk" })
  );
  expect(again()).toHaveLength(1);
});

test("a message sent during the pause opens no thread and shares nothing with the agent", async () => {
  await show({ paused: true });
  store.navigate({ id: dm.id, kind: "conversation" });
  const sends = async (id: string): Promise<void> => {
    await store.sendMessage(dm.id, id);
    await news({
      message: {
        at: 1,
        author: { id: "me", kind: "person" },
        conversationId: dm.id,
        id,
        text: id,
      },
      type: "message",
    });
  };
  expect(box()).toBeNull();
  await sends("first");
  expect(store.getState().panel).toBeNull();

  await news({ paused: false, type: "agents_paused" });
  expect(box()).not.toBeNull();
  await sends("second");
  expect(store.getState().panel).toStrictEqual({
    id: "second",
    kind: "thread",
  });
});

test("a channel tells only whoever had a reply stopped there", async () => {
  await show({ at: room, paused: true });
  expect(status()).toBe("");
  await news({
    conversationId: room.id,
    replies: [stopped(room.id)],
    type: "agent_replies",
  });
  expect(status()).toBe(L("ui.postgresAgents.paused"));
});

test("on SQLite the menu keeps its words and its own way", async () => {
  await show({ postgres: false });
  await click(await item("ui.workspaces.pauseTheTeam"));
  expect(asked()).toStrictEqual([
    ["updateSettings", { patch: { paused: true } }],
  ]);
});
