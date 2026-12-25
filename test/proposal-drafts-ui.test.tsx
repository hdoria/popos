// The page keeps what was written over a proposal, and in the message field,
// while it reloads, and forgets both, and what was changed on an agent's page,
// once this device is signed out (src/renderer/src/App.tsx and signed-out.ts).
// So does the browser with the address someone asked to sign in with.
// What is kept, and for whom, is test/proposal-drafts.test.ts,
// test/message-retry-identity.test.ts and test/agent-edits.test.ts.
import { parseHTML } from "linkedom";
import { act } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import { toAgent } from "../src/shared/agents";
import type { Method, Params, Result } from "../src/shared/rpc";

const noop = (): void => {};
const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
const KEY = "tucano-proposal-drafts";
const MESSAGES = "tucano-drafts";
const EDITS = "tucano-agent-edits";
const tab = new Map<string, string>();
const EMAIL = "popos.myEmail.";
// What the browser keeps for every tab: its own keys are what is in it.
const browser: Record<string, string> = {};
Object.setPrototypeOf(browser, {
  getItem: (key: string) => browser[key] ?? null,
  removeItem: (key: string) => Reflect.deleteProperty(browser, key),
  setItem: (key: string, value: string) => {
    browser[key] = value;
  },
});
Object.assign(document, { oninput: null });
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } });
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  ResizeObserver: class {
    disconnect = noop;
    observe = noop;
  },
  document,
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  localStorage: browser,
  matchMedia: () => ({
    addEventListener() {},
    matches: false,
    removeEventListener() {},
  }),
  sessionStorage: {
    getItem: (key: string) => tab.get(key) ?? null,
    removeItem: (key: string) => tab.delete(key),
    setItem: (key: string, value: string) => tab.set(key, value),
  },
  window,
});

const snapshot = postgresSnapshot(
  {
    agents: [],
    boardReplies: [],
    conversations: [
      { id: "general", kind: "channel", members: [], name: "general" },
    ],
    former: [],
    managesAgents: true,
    messages: [],
    pendingDms: [],
    people: [{ about: "", id: "me", name: "Ana Prado", role: "owner" }],
    you: "me",
  },
  {
    agents: { manage: true, service: "unavailable" },
    installation: "Team",
    methods: [],
    name: "Ana Prado",
    prefs: { language: "en" },
  }
);
async function fakeCall<M extends Method>(
  method: M,
  ..._params: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  await Promise.resolve();
  if (method !== "snapshot") {
    throw new Error(`Nothing answers ${method}`);
  }
  // oxlint-disable-next-line no-unsafe-type-assertion -- the only one it answers
  return snapshot as Result<M>;
}
vi.mock(import("../src/renderer/src/rpc"), () => ({
  call: fakeCall,
  connect: async () => {
    await Promise.resolve();
  },
  disconnect() {},
}));

const { createRoot } = await import("react-dom/client");
const { editAgent, editsOf } = await import("../src/renderer/src/agent-edits");
const { App } = await import("../src/renderer/src/App");
const { composerDraft, setComposerDraft } =
  await import("../src/renderer/src/composer-drafts");
const { keepProposalDraft, proposalDraft } =
  await import("../src/renderer/src/proposal-drafts");
const { closeWithAccess } = await import("../src/renderer/src/signed-out");
const store = await import("../src/renderer/src/store");

const settle = async (what: () => void): Promise<void> => {
  await act(async () => {
    what();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};
const hear = (name: string): void => {
  window.dispatchEvent(new window.Event(name));
};
const emails = (): string[] =>
  Object.keys(browser)
    .filter((key) => key.startsWith(EMAIL))
    .map((key) => key.slice(EMAIL.length))
    .toSorted();
const holder = document.querySelector("#root");
if (holder === null) {
  throw new Error("no place for the page");
}
const root = createRoot(holder);
closeWithAccess(root);

const agent = toAgent(
  {
    createdAt: 1,
    handle: "desk",
    id: "a1",
    instructions: "Be kind",
    look: { color: "rose" },
    name: "Desk",
    role: "",
    updatedAt: 1,
    wiki: "none",
  },
  true
);

beforeEach(async () => {
  tab.set(KEY, JSON.stringify({ account: "someone else", drafts: {} }));
  Object.assign(browser, {
    [`${EMAIL}bia`]: "7",
    [`${EMAIL}bia.asked`]: "0 bia@example.com",
    [`${EMAIL}me`]: "10",
    [`${EMAIL}me.asked`]: "0 ana@example.com",
    theme: "dark",
  });
  // Drawn before it knows who it is, as the page is (main.tsx).
  await settle(() => {
    root.render(<App />);
  });
  await act(store.start);
});
afterEach(async () => {
  await settle(() => {
    root.unmount();
  });
});

test("keeps them for a reload, and drops them when this device is signed out", async () => {
  // Read, and out of the tab, as soon as the page knows who it is.
  expect(tab.get(KEY)).toBeUndefined();
  // Someone signed in with a link, after her: hers is not left for them to find.
  expect(emails()).toStrictEqual(["bia", "me", "me.asked"]);
  keepProposalDraft("p1", { words: { title: "Call Ana" } });
  await settle(() => {
    setComposerDraft("general", "On my way");
  });
  editAgent(agent, { instructions: "Be brief" });
  hear("tucano:reloading");
  expect(tab.get(KEY)).toContain("Call Ana");
  expect(tab.get(MESSAGES)).toContain("On my way");
  expect(tab.get(EDITS)).toContain("Be brief");
  // Written after the line dropped, before the page went.
  keepProposalDraft("p1", { words: { title: "Call Bia" } });
  hear("pagehide");
  expect(tab.get(KEY)).toContain("Call Bia");
  await settle(() => {
    hear("tucano:signed-out");
  });
  // This server sends no email, and the page has nothing of it on screen.
  expect(emails()).toStrictEqual(["bia", "me"]);
  expect(browser.theme).toBe("dark");
  expect(proposalDraft("p1")).toStrictEqual({});
  expect(composerDraft("general")).toBe("");
  expect(editsOf("a1")).toStrictEqual({});
  // The page still goes, and leaves nothing, also of what was typed meanwhile.
  keepProposalDraft("p1", { typed: { title: "Call Caio" } });
  await settle(() => {
    setComposerDraft("general", "Almost there");
  });
  editAgent(agent, { instructions: "Be brief and kind" });
  hear("pagehide");
  expect(tab.get(KEY)).toBeUndefined();
  expect(tab.get(MESSAGES)).toBeUndefined();
  expect(tab.get(EDITS)).toBeUndefined();
});
