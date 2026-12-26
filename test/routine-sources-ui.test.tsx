// What a routine can look up by itself, as whoever opens it reads it, on the calendar's panel and on Leve's routine
// page: asked when it opens, never with the page, and asked again when the list of routines comes anew. The server is a
// stand-in, and each question waits for the test to answer it.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import { toAgent } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import type { Method, Params, Result } from "../src/shared/rpc";
import type {
  Conversation,
  Routine,
  RoutineSources,
} from "../src/shared/types";
import { keepFocus } from "./helpers/keep-focus";

const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
keepFocus(window);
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

interface Question {
  answer: (sources: RoutineSources) => void;
  id: string;
  lose: (error: Error) => void;
}
let state: State;
let asked: Question[] = [];
const answers = {
  routineSources: async ({ id }: { id: string }) =>
    await new Promise<RoutineSources>((resolve, reject) => {
      asked.push({ answer: resolve, id, lose: reject });
    }),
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
}));
vi.mock(import("../src/renderer/src/store"), async (original) => ({
  ...(await original()),
  loadOlder: async () => {
    await Promise.resolve();
  },
  navigate: vi.fn<() => void>(),
  useStore: <T,>(select: (s: State) => T): T => select(state),
}));
const { createRoot } = await import("react-dom/client");
const { NoAnswer, Refused } = await import("../src/renderer/src/rpc-errors");
const { setServed } = await import("../src/renderer/src/served");
const { getState } = await import("../src/renderer/src/store");
const { setAgentAccess } = await import("../src/renderer/src/postgres-agents");
const { RoutinesPage } =
  await import("../src/renderer/src/components/Routines");
const { RoutinePage } =
  await import("../src/renderer/src/components/leve/Routine");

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
  prompt: "Review the garden log.",
  schedule: { days: [1, 2, 3, 4, 5], time: "09:00" },
  scope: "channel",
};
const later: Routine = {
  ...weekly,
  id: "later",
  name: "Water",
  schedule: { days: [1, 2, 3, 4, 5], time: "15:00" },
};
const word = (key: string): string => L(`ui.routineSources.${key}`);

let root: ReturnType<typeof createRoot>;
let page: () => ReactNode;
const render = async (patch: Partial<State> = {}): Promise<void> => {
  await act(async () => {
    state = { ...state, ...patch };
    root.render(page());
    await Promise.resolve();
  });
};
const settle = async (change: () => void): Promise<void> => {
  await act(async () => {
    change();
    await Promise.resolve();
  });
};
const click = async (element: Element | null | undefined): Promise<void> => {
  await settle(() => {
    element?.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
};
const block = (name: string): Element | undefined =>
  [...document.querySelectorAll(".cal__ev")].find((e) =>
    e.textContent?.includes(name)
  );
const lines = (): (string | null)[] =>
  [...document.querySelectorAll(".rt-sources p")].map((p) => p.textContent);
const last = (): Question => {
  const question = asked.at(-1);
  if (question === undefined) {
    throw new Error("It asked nothing");
  }
  return question;
};
const answered = async (sources: RoutineSources): Promise<void> => {
  await settle(() => {
    last().answer(sources);
  });
};
const said = (reads: string): string[] => [
  L("ui.routineSources.reads", { list: reads }),
  word("onlyReads"),
];
const failed = `${L("ui.agentPage.couldntLoad")} ${L("ui.peopleRoles.tryAgain")}`;

// What a screen reader says of the card as it changes: the whole text of the region that was there when the page
// opened, each time it changes. A text that comes in with a region of its own, or with none, may go unheard.
const listen = (): { heard: string[]; region: Element; stop: () => void } => {
  const region = document.querySelector('.rt-sources [role="status"]');
  if (region === null) {
    throw new Error("Nothing is announced");
  }
  const heard: string[] = [];
  const observer = new window.MutationObserver(() => {
    if (region.textContent !== "") {
      heard.push(region.textContent);
    }
  });
  observer.observe(region, {
    characterData: true,
    childList: true,
    subtree: true,
  });
  return {
    heard,
    region,
    stop: () => {
      observer.disconnect();
    },
  };
};
const ANNOUNCED = '[role="status"], [role="alert"], [aria-live]';

const PAGES: { name: string; open: (r: Routine) => Promise<void> }[] = [
  {
    name: "the calendar's panel",
    open: async (r) => {
      page = () => <RoutinesPage />;
      await render();
      await click(block(r.name));
    },
  },
  {
    name: "Leve's routine page",
    open: async (r) => {
      page = () => <RoutinePage id={r.id} />;
      await render();
    },
  },
];

describe("what a routine can look up, on its page", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2027-03-10T08:00:00Z"));
    asked = [];
    const cedar = {
      createdAt: 1,
      handle: "cedar",
      id: "cedar",
      instructions: "",
      name: "cedar",
      updatedAt: 1,
      wiki: "none" as const,
    };
    state = {
      ...getState(),
      agents: [toAgent(cedar, false)],
      conversations: [garden],
      people: [{ about: "", id: "raven", name: "Raven", role: "member" }],
      ready: true,
      routines: [weekly, later],
      you: "raven",
    };
    setServed({
      postgres: { methods: ["listRoutines", "routineSources"] },
    });
    setAgentAccess({ manage: false, service: "available" });
    const at = document.querySelector("#root");
    if (at === null) {
      throw new Error("No page");
    }
    root = createRoot(at);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    setServed({});
    setAgentAccess(undefined);
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it.each(PAGES)("says each kind of source on $name", async ({ open }) => {
    await open(weekly);
    expect(asked.map((q) => q.id)).toStrictEqual(["weekly"]);
    await answered({
      kinds: ["wiki", "documents", "skills", "threads", "services"],
      services: ["Agenda", "Tracker"],
    });
    // A run reads the team's own or one service, never both.
    expect(lines()).toStrictEqual(
      said(
        "a wiki, documentos, skills e threads anteriores daqui ou um dos serviços Agenda e Tracker"
      )
    );

    // Whoever may not read their names still reads that there is one.
    await render({ routines: [{ ...weekly }, later] });
    await answered({ kinds: ["wiki", "services"] });
    expect(lines()).toStrictEqual(said("a wiki ou um serviço conectado"));

    await render({ routines: [{ ...weekly }, later] });
    await answered({ kinds: ["services"], services: ["Agenda"] });
    expect(lines()).toStrictEqual(said("o serviço Agenda"));
  });

  it.each(PAGES)(
    "tells no source at all from one that needs a review, on $name",
    async ({ open }) => {
      await open(weekly);
      await answered({ kinds: [] });
      expect(lines()).toStrictEqual([word("nothing")]);
      await render({ routines: [{ ...weekly }, later] });
      await answered({ kinds: [], review: true });
      expect(lines()).toStrictEqual([word("reviewShared")]);
      const own: Routine = { ...weekly, owner: "raven", scope: "me" };
      await render({ routines: [own, later] });
      await answered({ kinds: [], review: true });
      expect(lines()).toStrictEqual([word("reviewOwn")]);
    }
  );

  it.each(PAGES)(
    "never says it looks nothing up because the server can't be asked, on $name",
    async ({ open }) => {
      await open(weekly);
      expect(lines()).toStrictEqual([L("ui.workspaceManager.loading")]);
      // Lost by the network once: the next goes by itself.
      await settle(() => {
        last().lose(new NoAnswer("lost"));
      });
      expect(lines()).toStrictEqual([L("ui.workspaceManager.loading")]);
      await settle(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(asked).toHaveLength(2);
      await settle(() => {
        last().lose(new Refused("no", "not-found"));
      });
      expect(lines()).toStrictEqual([failed]);
      await click(document.querySelector(".rt-sources button"));
      await answered({ kinds: ["wiki"] });
      expect(lines()).toStrictEqual(said(word("wiki")));
      // Nor keeps on the page what it said before.
      await render({ routines: [{ ...weekly }, later] });
      await settle(() => {
        last().lose(new Refused("no", "not-found"));
      });
      expect(lines()).toStrictEqual([failed]);
    }
  );

  it.each(PAGES)(
    "has a screen reader say the answer as it comes, and a failure, on $name",
    async ({ open }) => {
      await open(weekly);
      const { heard, region, stop } = listen();
      try {
        expect(region.textContent).toBe(L("ui.workspaceManager.loading"));
        await answered({ kinds: ["wiki"] });
        expect(heard).toStrictEqual([said(word("wiki")).join("")]);
        await render({ routines: [{ ...weekly }, later] });
        await answered({ kinds: [], review: true });
        expect(heard.slice(1)).toStrictEqual([word("reviewShared")]);

        // Said apart, at once, with the button that asks again.
        await render({ routines: [{ ...weekly }, later] });
        await settle(() => {
          last().lose(new Refused("no", "not-found"));
        });
        const alert = document.querySelector('.rt-sources [role="alert"]');
        expect(alert?.textContent).toBe(failed);
        expect(region.textContent).toBe("");
        await click(alert?.querySelector("button"));
        await answered({ kinds: ["wiki"] });
        expect(heard.slice(2)).toStrictEqual([said(word("wiki")).join("")]);

        // The same region all along, and none inside another.
        expect([
          ...document.querySelectorAll(".rt-sources [role]"),
        ]).toStrictEqual([region]);
        expect(region.parentElement?.closest(ANNOUNCED)).toBeNull();
      } finally {
        stop();
      }
    }
  );

  it.each(PAGES)(
    "has a screen reader say nothing when a new read brings the same, on $name",
    async ({ open }) => {
      await open(weekly);
      const { heard, stop } = listen();
      try {
        const same: RoutineSources = {
          kinds: ["wiki", "services"],
          services: ["Agenda"],
        };
        await answered(same);
        expect(heard).toHaveLength(1);
        await render({ routines: [{ ...weekly }, later] });
        expect(asked).toHaveLength(2);
        await answered({ ...same, kinds: [...same.kinds] });
        expect(heard).toHaveLength(1);
        // And only the new text once it is another.
        await render({ routines: [{ ...weekly }, later] });
        await answered({ kinds: ["wiki"] });
        expect(heard.slice(1)).toStrictEqual([said(word("wiki")).join("")]);
      } finally {
        stop();
      }
    }
  );

  it.each(PAGES)(
    "keeps the keyboard at the answer that came in place of the button, on $name",
    async ({ open }) => {
      await open(weekly);
      await settle(() => {
        last().lose(new Refused("no", "not-found"));
      });
      const again = document.querySelector<HTMLElement>(".rt-sources button");
      again?.focus();
      await click(again);
      expect(document.activeElement).toBe(again);
      await answered({ kinds: ["wiki"] });
      const place = document.activeElement;
      expect(place?.getAttribute("aria-label")).toBe(word("title"));
      expect(place?.textContent).toBe(said(word("wiki")).join(""));
    }
  );

  it.each(PAGES)(
    "never shows one routine's answer on another, on $name",
    async ({ open }) => {
      await open(weekly);
      const first = last();
      await open(later);
      expect(last().id).toBe("later");
      await settle(() => {
        first.answer({ kinds: ["wiki"] });
      });
      expect(lines()).toStrictEqual([L("ui.workspaceManager.loading")]);
      await answered({ kinds: ["documents"] });
      expect(lines()).toStrictEqual(said(word("documents")));
      await open(weekly);
      expect(lines()).toStrictEqual([L("ui.workspaceManager.loading")]);
    }
  );

  it.each(PAGES)(
    "asks nothing of a server that doesn't answer it, on $name",
    async ({ open }) => {
      setServed({ postgres: { methods: ["listRoutines"] } });
      await open(weekly);
      expect(document.querySelector(".rt-sources")).toBeNull();
      expect(document.body.textContent).not.toContain(word("title"));
      expect(asked).toStrictEqual([]);
    }
  );

  it("asks for none with the page, and keeps the panel inside the window as it grows", async () => {
    page = () => <RoutinesPage />;
    await render();
    expect(asked).toStrictEqual([]);
    const proto = window.HTMLElement.prototype;
    const rect: DOMRect = {
      bottom: 634,
      height: 34,
      left: 100,
      right: 200,
      toJSON: () => null,
      top: 600,
      width: 100,
      x: 100,
      y: 600,
    };
    Object.defineProperty(proto, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.querySelector(".rt-sources p + p") === null ? 200 : 400;
      },
    });
    const before = Object.getOwnPropertyDescriptor(
      window.Element.prototype,
      "getBoundingClientRect"
    );
    window.Element.prototype.getBoundingClientRect = () => rect;
    try {
      const top = (): string | undefined =>
        document.querySelector<HTMLElement>(".cal-pop")?.style.top;
      await click(block("Seeds"));
      expect(top()).toBe("588px");
      await answered({ kinds: ["wiki"] });
      expect(top()).toBe("428px");
    } finally {
      Reflect.deleteProperty(proto, "offsetHeight");
      if (before !== undefined) {
        Object.defineProperty(
          window.Element.prototype,
          "getBoundingClientRect",
          before
        );
      }
    }
  });
});
