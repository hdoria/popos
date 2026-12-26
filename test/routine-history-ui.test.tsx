// The runs from before what the app opened with, on the page that draws routines by day (docs/postgres-opening.md,
// "Older runs"): it asks for the days it shows, once, says when they didn't
// come, and starts over with a new opening.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toAgent } from "../src/shared/agents";
import type { BoardReplyProgress } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import type { RoutineRuns } from "../src/shared/routine-runs";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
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
  history: { replaceState: vi.fn<() => void>() },
  innerHeight: 840,
  innerWidth: 1200,
  localStorage: {
    getItem: () => null,
    removeItem: vi.fn<() => void>(),
    setItem: vi.fn<() => void>(),
  },
  location: { hash: "#/routines", pathname: "/", search: "" },
  matchMedia: () => ({
    addEventListener: vi.fn<() => void>(),
    matches: false,
    removeEventListener: vi.fn<() => void>(),
  }),
  requestAnimationFrame: () => 1,
  window,
});
Object.assign(document, { oninput: null });
Object.assign(window, {
  __TUCANO_WEB__: true,
  innerHeight: 840,
  innerWidth: 1200,
  tucano: { onNavigate: vi.fn<() => void>(), viewing: vi.fn<() => void>() },
});
vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: vi.fn<() => { destroy: () => void; update: () => void }>(() => ({
    destroy: vi.fn<() => void>(),
    update: vi.fn<() => void>(),
  })),
}));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// A Wednesday.
const NOW = new Date("2027-03-10T12:00:00Z").getTime();
const garden: Conversation = {
  id: "garden",
  kind: "channel",
  members: ["cedar"],
  name: "garden",
};
// Where the routine was moved to, in the test that moves it.
const barn: Conversation = { ...garden, id: "barn", name: "barn" };
const seeds: Routine = {
  agentId: "cedar",
  conversationId: garden.id,
  createdAt: 1,
  enabled: false,
  id: "seeds",
  lastAt: NOW - DAY,
  name: "Seeds",
  owner: "raven",
  prompt: "Say which seeds came in.",
  schedule: { days: [1, 2, 3, 4, 5], time: "09:00" },
  scope: "channel",
};
const run = (at: number, where = garden.id): Message => ({
  at,
  author: { id: seeds.id, kind: "routine" },
  conversationId: where,
  id: `run-${at}`,
  text: seeds.prompt,
});
const failed = (at: number, where = garden.id): BoardReplyProgress => ({
  agentId: "cedar",
  answerId: null,
  approvalUntil: null,
  conversationId: where,
  finishedAt: at + 1,
  requestId: `run-${at}`,
  status: "failed",
});

interface Span {
  before?: number;
  from: number;
}
const older = vi.fn<(span: Span) => Promise<RoutineRuns>>();
let methods: Method[] = [];
let since: Record<string, number> | undefined;
let sqlite = false;
let opened: Message[] = [];
let emit: (event: CoreEvent) => void = () => {
  throw new Error("Not connected");
};
const answers = {
  listRoutines: async () => {
    await Promise.resolve();
    return [];
  },
  routineRuns: older,
  snapshot: async () => {
    await Promise.resolve();
    return {
      agents: [
        toAgent(
          {
            createdAt: 1,
            handle: "cedar",
            id: "cedar",
            instructions: "",
            name: "Cedar",
            updatedAt: 1,
            wiki: "none",
          },
          false
        ),
      ],
      approvals: [],
      artifacts: [],
      browsers: [],
      computers: [],
      connectors: [],
      conversations: [garden, barn],
      memories: [],
      messages: opened,
      people: [{ about: "", id: "raven", name: "Raven", role: "owner" }],
      postgres: sqlite
        ? undefined
        : { agents: { manage: true, service: "available" }, methods },
      routines: [seeds],
      settings: {
        language: "en",
        onboarding: { done: true },
        theme: "system",
        workspaceName: "Office",
      },
      since,
      skills: [],
      you: "raven",
    };
  },
};
async function fakeCall<M extends Method>(
  method: M,
  ...params: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  const answer: unknown = Reflect.get(answers, method);
  if (typeof answer !== "function") {
    throw new TypeError(`Unexpected method: ${method}`);
  }
  // oxlint-disable-next-line typescript/no-unsafe-return -- each answer is of its own method
  return await Reflect.apply(answer, undefined, params);
}
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  call: fakeCall,
  connect: async (apply) => {
    await Promise.resolve();
    emit = apply;
  },
  disconnect: vi.fn<() => void>(),
}));
const { createRoot } = await import("react-dom/client");
const { NoAnswer } = await import("../src/renderer/src/rpc-errors");
const store = await import("../src/renderer/src/store");
const { RoutinesPage } =
  await import("../src/renderer/src/components/Routines");

// The opening sets the language.
const words = (): string => L("ui.routines.couldntLoadTheEarlierRuns");
const week = (which: "next" | "previous"): string =>
  `button[title="${L(`ui.routines.${which}Week`)}"]`;
let root: ReturnType<typeof createRoot>;
const settle = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 12; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each answer starts the next read
      await Promise.resolve();
    }
  });
};
const show = async (page: ReactNode): Promise<void> => {
  await act(async () => {
    root.render(page);
    await Promise.resolve();
  });
  await settle();
};
const click = async (selector: string): Promise<void> => {
  await act(async () => {
    document
      .querySelector(selector)
      ?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
  await settle();
};
const alert = (): string | undefined =>
  document.querySelector(".rt-older")?.textContent ?? undefined;
const spans = (): Span[] => older.mock.calls.map(([span]) => span);
const drawn = (): number =>
  document.querySelectorAll(".cal__ev.is-past").length;
const kept = (): number[] =>
  (store.getState().messages[garden.id] ?? []).map((m) => m.at);
// The squares of the card, oldest first, "!" for one that failed, and what it says beside them.
const card = (): [squares: string, words: string | undefined] => [
  [...document.querySelectorAll(".cal-pop__runs button")]
    .map((square) => (square.className === "is-bad" ? "!" : "."))
    .join(""),
  document.querySelector(".cal-pop__runs span")?.textContent ?? undefined,
];
const nothing = async ({ from }: Span): Promise<RoutineRuns> => {
  await Promise.resolve();
  return { messages: [], replies: [], since: from };
};

describe("the runs from before what the app opened with", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    methods = ["snapshot", "listRoutines", "markRead", "routineRuns"];
    since = { garden: NOW - 2 * HOUR };
    sqlite = false;
    opened = [run(NOW - DAY)];
    older.mockReset();
    older.mockImplementation(nothing);
    await store.start();
    const place = document.querySelector("#root");
    if (place === null) {
      throw new Error("Nowhere to draw");
    }
    root = createRoot(place);
  });
  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    vi.useRealTimers();
  });

  it("asks for the week it shows, then only for what a week further back is missing, and draws it", async () => {
    older.mockImplementationOnce(async ({ from }) => {
      await Promise.resolve();
      return {
        messages: [run(NOW - 2 * DAY)],
        replies: [failed(NOW - 2 * DAY)],
        since: from,
      };
    });
    older.mockImplementationOnce(async ({ from }) => {
      await Promise.resolve();
      return {
        messages: [run(NOW - 7 * DAY), run(NOW - 8 * DAY)],
        replies: [],
        since: from,
      };
    });
    await show(<RoutinesPage />);
    const [first] = spans();
    expect(spans()).toStrictEqual([{ from: first?.from }]);
    // The whole week on any clock, and the day before now.
    expect(first?.from).toBeLessThan(
      new Date("2027-03-07T00:00:00Z").getTime()
    );
    expect(drawn()).toBe(2);
    expect(document.querySelectorAll(".cal__mark.is-bad")).toHaveLength(1);
    await click(week("previous"));
    expect(spans()).toStrictEqual([
      { from: first?.from },
      { before: first?.from, from: (first?.from ?? 0) - 7 * DAY },
    ]);
    expect(drawn()).toBe(2);
    // Here already.
    await click(week("next"));
    await click(week("previous"));
    expect(older).toHaveBeenCalledTimes(2);
    expect(alert()).toBeUndefined();
  });

  it("goes on while an answer stops short of the week, each stretch from where the last one ended", async () => {
    older.mockImplementationOnce(async () => {
      await Promise.resolve();
      return {
        messages: [run(NOW - 26 * HOUR)],
        replies: [],
        since: NOW - 26 * HOUR,
      };
    });
    await show(<RoutinesPage />);
    const [first, second] = spans();
    expect(second).toStrictEqual({
      before: NOW - 26 * HOUR,
      from: first?.from,
    });
    expect(older).toHaveBeenCalledTimes(2);
    expect(drawn()).toBe(2);
  });

  it("says when they didn't come, keeps what it has, and asks again on a click", async () => {
    older.mockRejectedValueOnce(new Error("Refused"));
    await show(<RoutinesPage />);
    expect(alert()).toContain(words());
    expect(drawn()).toBe(1);
    await click(".rt-older button");
    expect(older).toHaveBeenCalledTimes(2);
    expect(alert()).toBeUndefined();
  });

  it("asks again by itself after the network loses it, without a word the first time", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    older.mockRejectedValueOnce(new NoAnswer("lost"));
    await show(<RoutinesPage />);
    expect(alert()).toBeUndefined();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await settle();
    expect(older).toHaveBeenCalledTimes(2);
    expect(alert()).toBeUndefined();
  });

  it("asks nothing of a server without the call, nor when every conversation came whole, until an opening changes that", async () => {
    since = undefined;
    await store.start();
    await show(<RoutinesPage />);
    since = { garden: NOW - 2 * HOUR };
    methods = ["snapshot", "listRoutines", "markRead"];
    await act(async () => {
      await store.start();
    });
    await settle();
    expect(older).not.toHaveBeenCalled();
    expect(alert()).toBeUndefined();
    methods = [...methods, "routineRuns"];
    await act(async () => {
      await store.start();
    });
    await settle();
    expect(older).toHaveBeenCalledOnce();
  });

  it("asks again by itself when the app opens again after they didn't come", async () => {
    older.mockRejectedValueOnce(new Error("Refused"));
    await show(<RoutinesPage />);
    expect(alert()).toContain(words());
    await act(async () => {
      await store.start();
    });
    await settle();
    expect(older).toHaveBeenCalledTimes(2);
    expect(alert()).toBeUndefined();
  });

  it("starts over with a new opening, and drops an answer to the one before", async () => {
    const late: ((runs: RoutineRuns) => void)[] = [];
    older.mockImplementationOnce(
      async () =>
        await new Promise((resolve) => {
          late.push(resolve);
        })
    );
    await show(<RoutinesPage />);
    const [span] = spans();
    await act(async () => {
      await store.start();
    });
    late[0]?.({
      messages: [run(NOW - 2 * DAY)],
      replies: [],
      since: span?.from ?? 0,
    });
    await settle();
    expect(kept()).toStrictEqual([NOW - DAY]);
    expect(spans()).toStrictEqual([{ from: span?.from }, { from: span?.from }]);
    await act(async () => {
      await store.start();
    });
    await settle();
    expect(older).toHaveBeenCalledTimes(3);
  });

  it("never brings back a conversation lost while the answer was on its way", async () => {
    older.mockImplementationOnce(async ({ from }) => {
      await Promise.resolve();
      emit({ id: garden.id, type: "conversation_removed" });
      return {
        messages: [run(NOW - 2 * DAY), run(NOW - 3 * DAY, "unknown")],
        replies: [failed(NOW - 2 * DAY)],
        since: from,
      };
    });
    await show(<RoutinesPage />);
    expect(older).toHaveBeenCalledOnce();
    expect(kept()).toStrictEqual([]);
    expect(store.getState().messages).not.toHaveProperty("unknown");
  });

  it("keeps the words a run's request was changed to while the answer was on its way", async () => {
    const old = run(NOW - 2 * DAY);
    older.mockImplementationOnce(async ({ from }) => {
      await Promise.resolve();
      emit({
        message: { ...old, editedAt: NOW, text: "Changed" },
        type: "message_changed",
      });
      return { messages: [old], replies: [], since: from };
    });
    await show(<RoutinesPage />);
    expect(
      store.getState().messages[garden.id]?.find((m) => m.id === old.id)?.text
    ).toBe("Changed");
  });

  it("doesn't show older runs in the conversation, which goes on from where it was", async () => {
    older.mockImplementationOnce(async ({ from }) => {
      await Promise.resolve();
      return { messages: [run(NOW - 9 * DAY)], replies: [], since: from };
    });
    await show(<RoutinesPage />);
    expect(kept()).toStrictEqual([NOW - 9 * DAY, NOW - DAY]);
    expect(store.getState().history).toStrictEqual({ garden: NOW - 2 * HOUR });
  });

  it("draws a routine's last runs on its card, and never counts what it has as all of them", async () => {
    const all = Array.from({ length: 60 }, (_, i) => run(NOW - (i + 1) * DAY));
    // As the server answers: the stretch, and the last 14 with the first one.
    older.mockImplementation(async ({ before, from }) => {
      await Promise.resolve();
      const messages = all.filter(
        ({ at }, i) =>
          (at >= from && at < (before ?? NOW)) ||
          (before === undefined && i < 14)
      );
      const replies = [failed(NOW - 14 * DAY), failed(NOW - DAY)];
      return { messages, replies, since: from };
    });
    await show(<RoutinesPage />);
    await click(".cal__ev.is-past");
    expect(kept()).toHaveLength(14);
    expect(card()).toStrictEqual(["!............!", "last runs"]);
    for (let i = 0; i < 3; i += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one week after the other
      await click(week("previous"));
    }
    await click(".cal__ev.is-past");
    expect(kept().length).toBeGreaterThan(14);
    expect(kept().length).toBeLessThan(all.length);
    expect(card()).toStrictEqual(["!............!", "last runs"]);
  });

  it("draws the last ones of a routine that moved, not the last of where it was", async () => {
    // The barn's own messages go further back, so its runs are read first.
    opened = [
      {
        ...run(NOW - 40 * DAY, barn.id),
        author: { id: "raven", kind: "person" },
      },
      run(NOW - 2 * DAY),
      run(NOW - DAY, barn.id),
    ];
    older.mockImplementationOnce(async ({ from }) => {
      await Promise.resolve();
      return {
        messages: Array.from({ length: 14 }, (_, i) =>
          run(NOW - (i + 2) * DAY)
        ),
        replies: [failed(NOW - DAY, barn.id)],
        since: from,
      };
    });
    await store.start();
    await show(<RoutinesPage />);
    await click(".cal__ev.is-past");
    expect(card()).toStrictEqual([".............!", "last runs"]);
    // From the list too, where it is off: the card opens at its last run.
    await click(".segmented button:last-child");
    await click(".rt-offbtn");
    await click(".rt-row.is-off .rt-row__open");
    const status = document.querySelector(".cal-pop__status")?.className;
    await click(".segmented button:first-child");
    expect(status).toContain("is-danger");
  });

  it("says it of the one run the app opened with, while the others are on their way", async () => {
    const late: ((runs: RoutineRuns) => void)[] = [];
    older.mockImplementationOnce(
      async () =>
        await new Promise((resolve) => {
          late.push(resolve);
        })
    );
    await show(<RoutinesPage />);
    await click(".cal__ev.is-past");
    expect(card()).toStrictEqual([".", "last run"]);
    // The next read waits for this one.
    late[0]?.({ messages: [], replies: [], since: 0 });
    await settle();
  });

  it("still says how many times it ran on SQLite, which brings them all", async () => {
    sqlite = true;
    since = undefined;
    await store.start();
    await show(<RoutinesPage />);
    await click(".cal__ev.is-past");
    expect(card()).toStrictEqual([".", "ran once"]);
    await act(async () => {
      emit({ message: run(NOW - 2 * DAY), type: "message" });
      await Promise.resolve();
    });
    expect(card()).toStrictEqual(["..", "ran 2 times"]);
  });
});
