// How a routine's run that found nothing new reads: on its request in the conversation and in the thread, on the
// routines' page for whoever asked and for anyone else, and on Leve's routine page. The server says it on the request
// (`noNews`), at once or when the page opens, and the page never works it out by itself.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import { toAgent } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import { noNewsPhrase } from "../src/shared/routine-news";
import type { Conversation, Message, Routine } from "../src/shared/types";

const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  ResizeObserver: class {
    disconnect = vi.fn<() => void>();
    observe = vi.fn<() => void>();
  },
  cancelAnimationFrame: vi.fn<() => void>(),
  document,
  innerHeight: 840,
  innerWidth: 1200,
  matchMedia: () => ({ matches: true }),
  requestAnimationFrame: () => 1,
  window,
});
Object.assign(document, { oninput: null });
Object.assign(window, { innerHeight: 840, innerWidth: 1200 });
vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: vi.fn<() => { destroy: () => void; update: () => void }>(() => ({
    destroy: vi.fn<() => void>(),
    update: vi.fn<() => void>(),
  })),
}));

let state: State;
vi.mock(import("../src/renderer/src/store"), async (original) => ({
  ...(await original()),
  getState: () => state,
  loadOlder: async () => {
    await Promise.resolve();
  },
  navigate: vi.fn<() => void>(),
  openThread: vi.fn<() => void>(),
  useStore: <T,>(select: (s: State) => T): T => select(state),
}));
const { createRoot } = await import("react-dom/client");
const { setServed } = await import("../src/renderer/src/served");
const store = await vi.importActual<typeof import("../src/renderer/src/store")>(
  "../src/renderer/src/store"
);
const { agentNews, setAgentAccess } =
  await import("../src/renderer/src/postgres-agents");
const { MessageRow } =
  await import("../src/renderer/src/components/Conversation");
const { RoutinesPage } =
  await import("../src/renderer/src/components/Routines");
const { RoutinePage } =
  await import("../src/renderer/src/components/leve/Routine");

const AT = new Date("2027-03-10T08:00:00Z").getTime();
const garden: Conversation = {
  id: "garden",
  kind: "channel",
  members: ["cedar"],
  name: "garden",
};
const weekly: Routine = {
  agentId: "cedar",
  conversationId: garden.id,
  createdAt: 1,
  enabled: true,
  id: "weekly",
  name: "Seeds",
  owner: "fern",
  prompt: "Say which seeds came in.",
  schedule: { days: [1, 2, 3, 4, 5], time: "09:00" },
  scope: "channel",
};
const ask: Message = {
  at: AT - 60_000,
  author: { id: weekly.id, kind: "routine" },
  conversationId: garden.id,
  id: "ask",
  routine: { late: false, name: weekly.name, scheduledAt: AT - 60_000 },
  text: weekly.prompt,
};
const calm: Message = { ...ask, noNews: true };
// Said later in the request's thread, by the same agent, to someone who wrote there.
const said: Message = {
  ...ask,
  at: AT - 30_000,
  author: { id: "cedar", kind: "agent" },
  id: "said",
  text: "Two came in last week",
  threadId: ask.id,
};
const QUIET = noNewsPhrase();

let root: ReturnType<typeof createRoot>;
const render = async (page: ReactNode, messages: Message[]): Promise<void> => {
  await act(async () => {
    state = { ...state, messages: { [garden.id]: messages } };
    root.render(page);
    await Promise.resolve();
  });
};
const click = async (element: Element | null | undefined): Promise<void> => {
  await act(async () => {
    element?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const button = (words: string): Element | undefined =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === words
  );
const text = (selector: string): string =>
  document.querySelector(selector)?.textContent ?? "";

describe("a routine's run with nothing new, on the screen", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(AT));
    state = {
      ...store.getState(),
      agents: [
        toAgent(
          {
            createdAt: 1,
            handle: "cedar",
            id: "cedar",
            instructions: "",
            name: "cedar",
            updatedAt: 1,
            wiki: "none",
          },
          false
        ),
      ],
      conversations: [garden],
      people: [{ about: "", id: "raven", name: "Raven", role: "member" }],
      ready: true,
      routines: [weekly],
      you: "raven",
    };
    setServed({ postgres: { methods: ["listRoutines", "watchRoutine"] } });
    setAgentAccess({ manage: false, service: "available" });
    const host = document.querySelector("#root");
    if (!host) {
      throw new Error("The page has no root");
    }
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    setServed({});
    // oxlint-disable-next-line unicorn/no-useless-undefined -- the argument is required
    setAgentAccess(undefined);
    vi.useRealTimers();
  });

  it("says so on the request, once the server does, in Completo and in Leve", async () => {
    for (const viewMode of ["completo", "leve"] as const) {
      state = { ...state, settings: { ...state.settings, viewMode } };
      // oxlint-disable-next-line eslint/no-await-in-loop -- one screen after the other
      await render(<MessageRow grouped={false} message={ask} />, [ask]);
      expect(text(".msg--routine")).toContain(ask.text);
      expect(text(".msg--routine")).not.toContain(QUIET);
      // oxlint-disable-next-line eslint/no-await-in-loop -- one screen after the other
      await render(<MessageRow grouped={false} message={calm} />, [calm]);
      expect(text(".msg--routine")).toContain(ask.text);
      expect(text(".msg__no-news")).toBe(QUIET);
    }
  });

  it("says so on the routines' page, to whoever reads it, and offers the conversation in place of a reply", async () => {
    await render(<RoutinesPage />, [ask]);
    await click(button(L("ui.routines.list")));
    expect(text(".rt-row__last")).toBe("");
    await render(<RoutinesPage />, [calm]);
    expect(text(".rt-row__last")).toBe(QUIET);
    await click(document.querySelector(".rt-row__open"));
    expect(text(".cal-pop__status")).toContain(QUIET);
    expect(
      document.querySelector(".cal-pop__runs button")?.getAttribute("title")
    ).toContain(QUIET);
    expect(
      document.querySelector(".cal-pop__runs button")?.className
    ).toContain("is-ok");
    expect(button(L("ui.routines.seeTheReply"))).toBeUndefined();
    expect(button(L("ui.routines.openTheConversation"))).toBeDefined();
    await click(button(L("ui.routines.week")));
  });

  it("goes by the request for whoever asked too, and never by what was said later in its thread", async () => {
    await act(async () => {
      agentNews({
        conversationId: garden.id,
        replies: [
          {
            agentId: "cedar",
            conversationId: garden.id,
            createdAt: AT,
            id: "reply",
            requestId: ask.id,
            status: "done",
          },
        ],
        type: "agent_replies",
      });
      await Promise.resolve();
    });
    await render(<RoutinesPage />, [calm, said]);
    await click(button(L("ui.routines.list")));
    expect(text(".rt-row__last")).toBe(QUIET);
    // One that answered is as it was.
    await render(<RoutinesPage />, [ask, said]);
    expect(text(".rt-row__last")).toBe(said.text);
    await click(button(L("ui.routines.week")));
  });

  it("says so on Leve's routine page, and still that one has no answer yet", async () => {
    await render(<RoutinePage id={weekly.id} />, [ask]);
    expect(text(".lv-done__text")).toBe(L("ui.leve.routine.noAnswerYet"));
    // What the agent says next in the conversation is not that run's.
    const { threadId: _, ...next } = said;
    await render(<RoutinePage id={weekly.id} />, [calm, next]);
    expect(text(".lv-done__text")).toBe(QUIET);
  });
});
