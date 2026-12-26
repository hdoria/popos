// What agents keep, as a page shows it (src/renderer/src/components/
// AgentMemories.tsx), over a server of the test's own. Who may read or change
// each one is the server's to say: test/postgres-agent-memories.test.ts.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentMemoryView } from "../src/shared/agent-memories";
import { L } from "../src/shared/lang";
import type { Method, Params, Result } from "../src/shared/rpc";
import { keepFocus } from "./helpers/keep-focus";

const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
keepFocus(window);
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } });
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  document,
  localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
  matchMedia: () => ({
    addEventListener() {},
    matches: false,
    removeEventListener() {},
  }),
  window,
});

const calls: [Method, unknown][] = [];
let answers: { [M in Method]?: () => Result<M> } = {};
async function fakeCall<M extends Method>(
  method: M,
  ...[p]: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  calls.push([method, p]);
  const answer: (typeof answers)[M] = answers[method];
  if (answer === undefined) {
    throw new Error(`Nothing answers ${method}`);
  }
  return await Promise.resolve(answer());
}
vi.mock(import("../src/renderer/src/rpc"), () => ({
  call: fakeCall,
  connect: async () => {
    await Promise.resolve();
  },
  disconnect() {},
}));
vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: vi.fn<() => { destroy: () => void; update: () => void }>(() => ({
    destroy: vi.fn<() => void>(),
    update: vi.fn<() => void>(),
  })),
}));

const { createRoot } = await import("react-dom/client");
const { MemoriesOfAgents } =
  await import("../src/renderer/src/components/AgentMemories");
const { setServed } = await import("../src/renderer/src/served");

const memory = (
  id: string,
  text: string,
  more: Partial<AgentMemoryView> = {}
): AgentMemoryView => ({
  agentId: "lia",
  canEdit: true,
  conversationId: "dm",
  id,
  keptAt: 1,
  keptBy: "ana",
  text,
  used: true,
  ...more,
});

let root: Root;
let kept: AgentMemoryView[] = [];
const settle = async (what: () => void): Promise<void> => {
  await act(async () => {
    what();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};
// The section with `words` searched for; `found`: the person's own notes have them.
const show = async (words = "", found = false): Promise<void> => {
  await settle(() => {
    root.render(
      <MemoriesOfAgents
        found={found}
        hit={(m) => m.text.includes(words)}
        shown
        words={words}
      />
    );
  });
};
const text = (): string => document.querySelector("#root")?.textContent ?? "";
const press = async (label: string): Promise<void> => {
  const button = [...document.querySelectorAll("button")].find(
    (b) => b.textContent === label
  );
  if (button === undefined) {
    throw new Error(`No button "${label}"`);
  }
  await settle(() => {
    button.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
};
const NOWHERE = L("ui.memory.noMemoryWith");
const TITLE = L("ui.agentMemories.title");

describe("what agents keep, on the Memory page", () => {
  beforeEach(() => {
    calls.length = 0;
    kept = [memory("m1", "Invoices leave on the 5th")];
    answers = {
      agentMemories: () => ({ memories: kept, more: false }),
      removeAgentMemory: () => {
        kept = [];
      },
    };
    setServed({ postgres: { methods: ["agentMemories"] } });
    const place = document.querySelector("#root");
    if (place === null) {
      throw new Error("The page has no root");
    }
    root = createRoot(place);
  });
  afterEach(async () => {
    await settle(() => {
      root.unmount();
    });
  });

  it("says that a search found nothing only when nothing did, and once", async () => {
    await show("Invoices");
    expect(text()).toContain("Invoices leave on the 5th");
    expect(text()).not.toContain(NOWHERE);

    await show("colors");
    expect(text()).toBe(`${NOWHERE} “colors”.`);

    // Only in the person's own notes: this section goes, and says nothing of them.
    await show("colors", true);
    expect(text()).toBe("");
    expect(document.querySelector(`[aria-label="${TITLE}"]`)).toBeNull();

    await show();
    expect(text()).toContain(TITLE);
    expect(text()).toContain("Invoices leave on the 5th");
  });

  it("says how a first one comes while there is none, and leaves a search to the page where they are not served", async () => {
    kept = [];
    await show();
    expect(text()).toContain(TITLE);
    expect(text()).toContain(L("ui.agentMemories.none"));

    setServed({ postgres: { methods: [] } });
    await show("colors");
    expect(text()).toBe(`${NOWHERE} “colors”.`);
    await show();
    expect(text()).toBe("");
  });

  it("keeps the keyboard at what came in place of the button, and has a screen reader say so", async () => {
    // Time also goes by on its own: `settle` waits for it.
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ["setTimeout", "clearTimeout"],
    });
    try {
      const { agentMemories } = answers;
      answers.agentMemories = () => {
        throw new Error("no");
      };
      await show();
      const again = document.querySelector<HTMLElement>(
        '[role="alert"] button'
      );
      const region = document.querySelector('[role="status"]');
      expect(region?.textContent).toBe("");
      again?.focus();
      expect(document.activeElement).toBe(again);

      if (agentMemories !== undefined) {
        answers.agentMemories = agentMemories;
      }
      await press(L("ui.peopleRoles.tryAgain"));
      expect(document.activeElement?.getAttribute("aria-label")).toBe(TITLE);
      expect(document.activeElement?.textContent).toContain("Invoices");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(document.querySelector('[role="status"]')).toBe(region);
      expect(region?.textContent).toBe(
        L("ui.agentPage.loaded", { names: TITLE })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks before it deletes one, and offers no change to who may not", async () => {
    await show();
    await press(L("ui.agentMemories.remove"));
    expect(calls.map(([method]) => method)).not.toContain("removeAgentMemory");
    await press(L("ui.agentMemories.removeNow"));
    expect(calls).toContainEqual(["removeAgentMemory", { id: "m1" }]);
    expect(text()).not.toContain("Invoices");

    kept = [memory("m2", "Colors are set", { canEdit: false, used: false })];
    await settle(() => {
      root.render(null);
    });
    await show();
    expect(text()).toContain("Colors are set");
    expect(text()).toContain(L("ui.agentMemories.unused"));
    expect(text()).not.toContain(L("ui.agentMemories.unusedEdit"));
    expect(text()).not.toContain(L("ui.agentMemories.remove"));
  });
});
