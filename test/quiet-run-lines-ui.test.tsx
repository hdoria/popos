// The line that a routine's runs with nothing new are in a conversation on PostgreSQL, as someone reads and opens it:
// how many, when, each run with its hour, and the same line, open and under the same button, as runs come and go. In
// Completo and in Leve. Which runs go in it is in test/quiet-run-lines.test.ts.
import { parseHTML } from "linkedom";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import { toAgent } from "../src/shared/agents";
import { L, locale } from "../src/shared/lang";
import { noNewsPhrase } from "../src/shared/routine-news";
import type { Conversation, Message, Routine } from "../src/shared/types";

const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
const kept = new Map<string, string>();
const localStorage = {
  getItem: (key: string) => kept.get(key) ?? null,
  removeItem: (key: string) => kept.delete(key),
  setItem: (key: string, value: string) => kept.set(key, value),
};
Object.assign(globalThis, {
  CSS: { escape: (value: string) => value, supports: () => false },
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  ResizeObserver: class {
    disconnect = vi.fn<() => void>();
    observe = vi.fn<() => void>();
  },
  cancelAnimationFrame: vi.fn<() => void>(),
  document,
  localStorage,
  matchMedia: () => ({ matches: true }),
  requestAnimationFrame: () => 1,
  window,
});
Object.assign(document, { oninput: null });
const ROW = 40;
const cameToView: Element[] = [];
// The rows of the conversation, in order, in a test where they take up room.
const rows: string[] = [];
Object.assign(window.HTMLElement.prototype, {
  clientHeight: 600,
  // A run is a row under the ones before it, on a list scrolled this far. Everything else is at its top.
  getBoundingClientRect(this: HTMLElement) {
    const run = [...document.querySelectorAll(".no-news__run")].indexOf(this);
    const at = run === -1 ? rows.indexOf(this.dataset.id ?? "") : run;
    if (at === -1) {
      return { bottom: 0, top: 0 };
    }
    const { scrollTop } = document.querySelector(".messages") ?? this;
    return { bottom: (at + 1) * ROW - scrollTop, top: at * ROW - scrollTop };
  },
  offsetHeight: ROW,
  scrollHeight: 2000,
  scrollIntoView(this: Element) {
    cameToView.push(this);
  },
  scrollTop: 0,
});
vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: vi.fn<() => { destroy: () => void; update: () => void }>(() => ({
    destroy: vi.fn<() => void>(),
    update: vi.fn<() => void>(),
  })),
}));

let state: State;
const loadOlder = vi.fn<(id: string, through?: string) => Promise<boolean>>(
  async () => await Promise.resolve(true)
);
vi.mock(import("../src/renderer/src/store"), async (original) => ({
  ...(await original()),
  getState: () => state,
  loadOlder,
  useStore: <T,>(select: (s: State) => T): T => select(state),
}));
const { createRoot } = await import("react-dom/client");
const { setServed } = await import("../src/renderer/src/served");
const store = await vi.importActual<typeof import("../src/renderer/src/store")>(
  "../src/renderer/src/store"
);
const { MessageList } =
  await import("../src/renderer/src/components/Conversation");
const { lineKey } = await import("../src/renderer/src/routine-runs");
const { scopeSession, writeSession } =
  await import("../src/renderer/src/session");

const DAY = new Date(2027, 2, 10).getTime();
const HOUR = 3_600_000;
const garden: Conversation = {
  id: "garden",
  kind: "channel",
  members: ["cedar"],
  name: "garden",
};
const seeds: Routine = {
  agentId: "cedar",
  conversationId: garden.id,
  createdAt: 1,
  enabled: true,
  id: "seeds",
  name: "Seeds",
  owner: "fern",
  prompt: "Say which seeds came in.",
  schedule: { days: [1, 2, 3, 4, 5], time: "09:00" },
  scope: "channel",
};
const quiet = (id: string, hour: number): Message => ({
  at: DAY + hour * HOUR,
  author: { id: seeds.id, kind: "routine" },
  conversationId: garden.id,
  id,
  noNews: true,
  routine: { late: false, name: seeds.name, scheduledAt: DAY + hour * HOUR },
  text: `${seeds.prompt} (${id})`,
});
const [a, b, c, d] = [
  quiet("a", 9),
  quiet("b", 10),
  quiet("c", 11),
  quiet("d", 12),
];
const clock = (m: Message): string =>
  new Date(m.at).toLocaleTimeString(locale(), {
    hour: "2-digit",
    minute: "2-digit",
  });

let root: ReturnType<typeof createRoot>;
const replies = new Map<string, Message[]>();
const render = async (
  messages: Message[],
  more: { focus?: string; older?: boolean; replies?: undefined } = {}
): Promise<void> => {
  await act(async () => {
    state = { ...state, messages: { [garden.id]: messages } };
    root.render(
      <MessageList
        conversationId={garden.id}
        messages={messages}
        replies={replies}
        {...more}
      />
    );
    await Promise.resolve();
  });
};
const click = async (element: Element | null | undefined): Promise<void> => {
  await act(async () => {
    element?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const scroll = async (top: number): Promise<HTMLElement> => {
  const list = document.querySelector<HTMLElement>(".messages");
  if (!list) {
    throw new Error("The conversation has no list");
  }
  await act(async () => {
    list.scrollTop = top;
    list.dispatchEvent(new window.Event("scroll"));
    await Promise.resolve();
  });
  return list;
};
// The page before, on its way until the test lets it end.
const slowPage = (): (() => Promise<void>) => {
  let arrived: (() => void) | undefined;
  loadOlder.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      arrived = resolve;
    });
    return true;
  });
  return async () => {
    await act(async () => {
      arrived?.();
      await Promise.resolve();
    });
  };
};
const head = (): Element | null => document.querySelector(".no-news__head");
const expanded = (element: Element | null | undefined): string | null =>
  element?.getAttribute("aria-expanded") ?? null;
const runs = (): Element[] => [...document.querySelectorAll(".no-news__run")];
const count = (n: number): string =>
  L("ui.conversation.quietRunsWithNothingNew", { quiet: n });

describe("the line of a routine's runs with nothing new, on the screen", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(DAY + 15 * HOUR));
    kept.clear();
    cameToView.length = 0;
    rows.length = 0;
    loadOlder.mockClear();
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
      routines: [seeds],
      you: "raven",
    };
    setServed({ postgres: { methods: ["listRoutines"] } });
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
    scopeSession(undefined, "");
    vi.useRealTimers();
  });

  it.each(["completo", "leve"] as const)(
    "says how many and whether it is open, and opens to each run with its hour and request, in %s",
    async (viewMode) => {
      state = { ...state, settings: { ...state.settings, viewMode } };
      await render([a, b, c]);
      expect(document.querySelectorAll(".messages > [data-id]")).toHaveLength(
        1
      );
      expect(head()?.textContent).toContain("Seeds");
      expect(head()?.textContent).toContain(count(3));
      expect(expanded(head())).toBe("false");
      expect(document.body.textContent).not.toContain(seeds.prompt);
      await click(head());
      expect(expanded(head())).toBe("true");
      expect(runs().map((run) => run.textContent)).toStrictEqual(
        [a, b, c].map((m) => `${clock(m)}${noNewsPhrase()}`)
      );
      expect(runs().map(expanded)).toStrictEqual(["false", "false", "false"]);
      await click(runs().at(1));
      expect(runs().map(expanded)).toStrictEqual(["false", "true", "false"]);
      expect(document.querySelectorAll(".msg--routine")).toHaveLength(1);
      expect(document.querySelector(".msg--routine")?.textContent).toContain(
        b.text
      );
      await click(head());
      expect(expanded(head())).toBe("false");
      expect(runs()).toHaveLength(0);
    }
  );

  it("opens on the run someone came to see from another page", async () => {
    await render([a, b, c], { focus: "b" });
    expect(expanded(head())).toBe("true");
    expect(runs().map(expanded)).toStrictEqual(["false", "true", "false"]);
    expect(document.querySelector(".no-news")?.className).toContain("is-flash");
  });

  it("brings into view the run, not the line, which can be taller than the screen", async () => {
    await render([a, b, c], { focus: "c" });
    expect(cameToView).toStrictEqual([runs().at(2)]);
    // A message that is no run in a line, as before.
    cameToView.length = 0;
    const { noNews: _, ...news } = d;
    await render([a, b, c, news], { focus: "d" });
    expect(cameToView).toStrictEqual([document.querySelector('[data-id="d"]')]);
  });

  it("opens a line that was there on a run that comes later, where threads read in order", async () => {
    const more = { focus: "b", older: true, replies: undefined };
    await render([c, d], more);
    expect(expanded(head())).toBe("false");
    expect(cameToView).toStrictEqual([]);
    await render([a, b, c, d], more);
    expect(expanded(head())).toBe("true");
    expect(runs().map(expanded)).toStrictEqual([
      "false",
      "true",
      "false",
      "false",
    ]);
    expect(cameToView).toStrictEqual([runs().at(1)]);
    expect(document.querySelector(".no-news")?.className).toContain("is-flash");
  });

  it("keeps the run being read where it is when the page before puts others above it", async () => {
    await render([c, d], { focus: "c", older: true });
    // Close enough to the start for the page before to be asked for.
    const list = await scroll(200);
    expect(loadOlder).toHaveBeenCalledWith(garden.id);
    await render([a, b, c, d], { focus: "c", older: true });
    expect(list.scrollTop).toBe(200 + 2 * ROW);
  });

  it("keeps the place someone went on scrolling to while the page before was coming", async () => {
    const end = slowPage();
    await render([c, d], { focus: "c", older: true });
    await scroll(200);
    const list = await scroll(50);
    await render([a, b, c, d], { focus: "c", older: true });
    expect(list.scrollTop).toBe(50 + 2 * ROW);
    expect(loadOlder).toHaveBeenCalledOnce();
    await end();
  });

  it("counts only what came above when the end of the conversation grew meanwhile", async () => {
    const end = slowPage();
    await render([c, d], { older: true });
    // With no place of its own on the screen, what came is told by how much the list grew.
    Object.assign(document.querySelector(".no-news") ?? {}, {
      offsetHeight: 0,
    });
    const list = await scroll(200);
    Object.assign(list, { scrollHeight: 2100 });
    await scroll(150);
    Object.assign(list, { scrollHeight: 2100 + 2 * ROW });
    await render([a, b, c, d], { older: true });
    expect(list.scrollTop).toBe(150 + 2 * ROW);
    await end();
  });

  it("does not bring the run back into view when its line is drawn again after scrolling away", async () => {
    const said = Array.from({ length: 90 }, (_, i): Message => ({
      at: d.at + i,
      author: { kind: "system" },
      conversationId: garden.id,
      id: `said-${i}`,
      text: `row ${i}`,
    }));
    await render([a, b, c, ...said], { focus: "b" });
    expect(cameToView).toStrictEqual([runs().at(1)]);
    rows.push(lineKey(a.id), ...said.map((m) => m.id));
    const list = await scroll(0);
    Object.assign(list, { scrollHeight: rows.length * ROW });
    await scroll(1600);
    expect(head()).toBeNull();
    await scroll(800);
    expect(expanded(head())).toBe("true");
    expect(cameToView).toHaveLength(1);
  });

  it("stays open, under the same button and with the right count, as runs come and go", async () => {
    await render([b, c]);
    await click(head());
    await click(runs().at(1));
    const button = head();
    const [, run] = runs();
    const steps: [Message[], number][] = [
      [[b, c, d], 3],
      [[a, b, c, d], 4],
      [[a, c, d], 3],
      [[c, d], 2],
    ];
    for (const [messages, n] of steps) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one screen after the other
      await render(messages);
      expect(head()).toBe(button);
      expect(head()?.textContent).toContain(count(n));
      expect(expanded(head())).toBe("true");
      expect(runs()).toHaveLength(n);
      expect(runs()).toContain(run);
      expect(expanded(run)).toBe("true");
    }
  });

  it("is found again where someone stopped reading, by a message the server knows", async () => {
    scopeSession("garden", "raven");
    writeSession(
      "reading",
      JSON.stringify({ "chat/garden": { id: "no-news:b", offset: -30 } })
    );
    const end = slowPage();
    await render([d], { older: true });
    expect(loadOlder).toHaveBeenCalledWith(garden.id, "b");
    // The page came with an earlier run of the same line too.
    await render([a, b, c, d], { older: true });
    await end();
    expect(head()?.textContent).toContain(count(4));
    expect(document.querySelector<HTMLElement>(".messages")?.scrollTop).toBe(
      30
    );
  });
});
