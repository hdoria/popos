// The first setup on the page (src/renderer/src/components/FirstSetup.tsx),
// with the real store over a server of the test's own: what is asked of the
// server, how often, and what a late answer or a refusal leaves on the screen.
// The whole way through it is test/postgres-web-first-setup-ui.test.ts.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import { jobFrom } from "../src/shared/agent-templates";
import { toAgent } from "../src/shared/agents";
import type { FirstSetup as Missing } from "../src/shared/first-setup";
import { L } from "../src/shared/lang";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";

const noop = (): void => {};
const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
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
  localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
  matchMedia: () => ({
    addEventListener() {},
    matches: false,
    removeEventListener() {},
  }),
  window,
});

type Answers = {
  [M in Method]?: () => Result<M> | Promise<Result<M>>;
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
  return await answer();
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
vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: vi.fn<() => { destroy: () => void; update: () => void }>(() => ({
    destroy: vi.fn<() => void>(),
    update: vi.fn<() => void>(),
  })),
}));

const { createRoot } = await import("react-dom/client");
const { FirstSetup, FirstSetupNotice, useFirstSetupNews } =
  await import("../src/renderer/src/components/FirstSetup");
const { App } = await import("../src/renderer/src/App");
const { setServed } = await import("../src/renderer/src/served");
const store = await import("../src/renderer/src/store");

const lia = toAgent(
  {
    createdAt: 1,
    handle: "lia",
    id: "lia",
    instructions: "",
    name: "Lia",
    updatedAt: 1,
    wiki: "none",
  },
  true
);
const METHODS: Method[] = [
  "createAgent",
  "firstSetup",
  "openDm",
  "putOffFirstSetup",
];

let root: Root;
// What the server says is missing now.
let missing: Missing | null = null;

const agentNews = (): void => {
  emit({ agent: lia, type: "agent" });
};
const aiNews = (): void => {
  emit({ type: "ai" });
};
const settle = async (what: () => void): Promise<void> => {
  await act(async () => {
    what();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};
// As App shows it: over everything, or the notice over a conversation alone.
const Page = (): ReactNode => {
  useFirstSetupNews();
  const later = store.useStore((s) => s.firstSetup?.later);
  const chatting = store.useStore((s) => s.view?.kind === "conversation");
  return later === false ? <FirstSetup /> : chatting && <FirstSetupNotice />;
};
const show = async (setup: Missing | null): Promise<void> => {
  missing = setup;
  const snapshot = postgresSnapshot(
    {
      agents: setup?.agentId === undefined ? [] : [lia],
      boardReplies: [],
      conversations: [
        { id: "general", kind: "channel", members: [], name: "general" },
        { id: "dm-lia", kind: "dm", members: ["lia"], name: "Lia" },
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
      methods: METHODS,
      name: "Ana Prado",
      prefs: { language: "en" },
    }
  );
  if (snapshot.postgres !== undefined && setup !== null) {
    snapshot.postgres.firstSetup = setup;
  }
  answers = {
    createAgent: () => {
      missing = { agentId: "lia", later: false };
      emit({ agent: lia, type: "agent" });
      return lia;
    },
    firstSetup: () => missing,
    openDm: () => "dm-lia",
    putOffFirstSetup: noop,
    snapshot: () => snapshot,
  };
  await store.start();
  store.navigate({ id: "general", kind: "conversation" });
  await settle(() => {
    root.render(<Page />);
  });
  calls.length = 0;
};
const find = (selector: string): Element => {
  const found = document.querySelector(selector);
  if (found === null) {
    throw new Error(`nothing matches ${selector}`);
  }
  return found;
};
const title = (): string | null =>
  document.querySelector("h1")?.textContent ?? null;
const where = (): string | undefined => {
  const { view } = store.getState();
  return view?.kind === "conversation" ? view.id : view?.kind;
};
const submit = (): void => {
  find("form").dispatchEvent(
    new window.Event("submit", { bubbles: true, cancelable: true })
  );
};
// `detail`: which click of a double click, as a browser counts them.
const click = async (words: string, detail = 1): Promise<void> => {
  const button = [...document.querySelectorAll("button")].find(
    (b) => b.textContent === words
  );
  if (button === undefined) {
    throw new Error(`no button ${words}`);
  }
  await settle(() => {
    const event = new window.Event("click", { bubbles: true });
    button.dispatchEvent(Object.assign(event, { detail }));
  });
};
const asked = (method: Method): unknown[] =>
  calls.filter(([m]) => m === method).map(([, p]) => p);

describe("the first setup", () => {
  beforeEach(() => {
    root = createRoot(find("#root"));
  });
  afterEach(async () => {
    await settle(() => {
      root.unmount();
    });
    setServed({});
  });

  it("makes the first agent with the job's own words, once, and asks who talks to it", async () => {
    await show({ later: false });
    expect(title()).toBe(L("ui.firstSetup.jobTitle", { person: "Ana" }));
    const { createAgent } = answers;
    let answer = noop;
    answers.createAgent = async () => {
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return (await createAgent?.()) ?? lia;
    };
    await settle(submit);
    await settle(submit);
    await settle(() => {
      answer();
    });
    const { instructions, role } = jobFrom("support");
    expect(asked("createAgent")).toStrictEqual([
      {
        first: true,
        instructions,
        look: { color: "teal" },
        name: L("ui.firstSetup.supportName"),
        role,
      },
    ]);
    expect(title()).toBe(L("ui.firstSetup.aiTitle", { name: "Lia" }));
  });

  it("keeps the step and says why when the server refuses, then takes another try", async () => {
    await show({ later: false });
    const { createAgent } = answers;
    answers.createAgent = () => {
      throw new Error("Taken");
    };
    await settle(submit);
    expect(find('[role="alert"]').textContent).toContain("Taken");
    expect(title()).toBe(L("ui.firstSetup.jobTitle", { person: "Ana" }));
    if (createAgent !== undefined) {
      answers.createAgent = createAgent;
    }
    await settle(submit);
    expect(title()).toBe(L("ui.firstSetup.aiTitle", { name: "Lia" }));
  });

  it("says before the choice that a subscription doesn't answer the team", async () => {
    await show({ agentId: "lia", later: false });
    expect(find("fieldset").textContent).toContain(
      L("ui.firstSetup.meOnly", { name: "Lia" })
    );
  });

  it("opens the app when put off, says what is missing, and takes it up again", async () => {
    await show({ agentId: "lia", later: false });
    await click(L("ui.firstSetup.connectLater"));
    expect(title()).toBeNull();
    expect(find("aside").textContent).toContain(
      L("ui.firstSetup.noAi", { name: "Lia" })
    );
    await click(L("ui.newAgent.continue"));
    expect(title()).toBe(L("ui.firstSetup.aiTitle", { name: "Lia" }));
    expect(asked("putOffFirstSetup")).toStrictEqual([
      { later: true },
      { later: false },
    ]);
  });

  it("waits over its agent's conversation, where a page that reloads comes back to", async () => {
    await show({ agentId: "lia", later: false });
    expect(where()).toBe("dm-lia");
    expect(title()).toBe(L("ui.firstSetup.aiTitle", { name: "Lia" }));
  });

  it("doesn't leave on the second click of a double click", async () => {
    await show({ agentId: "lia", later: false });
    await click(L("ui.firstSetup.connectLater"), 2);
    expect(title()).toBe(L("ui.firstSetup.aiTitle", { name: "Lia" }));
  });

  it("stays put off when an answer asked for before it comes late", async () => {
    await show({ agentId: "lia", later: false });
    let answer = noop;
    answers.firstSetup = async () =>
      await new Promise((resolve) => {
        answer = () => {
          resolve({ agentId: "lia", later: false });
        };
      });
    await settle(aiNews);
    await click(L("ui.firstSetup.connectLater"));
    await settle(answer);
    expect(title()).toBeNull();
    expect(find("aside").textContent).toContain(
      L("ui.firstSetup.noAi", { name: "Lia" })
    );
  });

  it("goes away once an AI is connected on a page that doesn't show it", async () => {
    await show({ agentId: "lia", later: true });
    expect(find("aside").textContent).not.toBe("");
    await settle(() => {
      store.navigate({ kind: "people" });
    });
    expect(find("#root").textContent).toBe("");
    missing = null;
    await settle(aiNews);
    expect(where()).toBe("people");
    await settle(() => {
      store.navigate({ id: "general", kind: "conversation" });
    });
    expect(find("#root").textContent).toBe("");
  });

  it("goes away when its agent is archived", async () => {
    await show({ agentId: "lia", later: false });
    missing = null;
    await settle(() => {
      emit({ agent: { ...lia, archived: true }, type: "agent" });
    });
    expect(title()).toBeNull();
    expect(asked("openDm")).toStrictEqual([]);
  });

  // Skipped, an AI connected from its own page, and then the agent made here.
  it.each([
    ["before", true],
    ["after", false],
  ])(
    "opens the conversation when the AI came first and the agent's news come %s the answer",
    async (_, early) => {
      await show({ later: false });
      let made = noop;
      answers.createAgent = async () =>
        await new Promise((resolve) => {
          made = () => {
            resolve(lia);
          };
        });
      await settle(submit);
      missing = null;
      await settle(early ? agentNews : made);
      await settle(early ? made : agentNews);
      expect(asked("openDm")).toStrictEqual([{ agentId: "lia" }]);
      expect(where()).toBe("dm-lia");
      expect(title()).toBeNull();
    }
  );

  it("opens the conversation when the agent is made while an answer is on its way", async () => {
    await show({ later: false });
    let made = noop;
    answers.createAgent = async () =>
      await new Promise((resolve) => {
        made = () => {
          resolve(lia);
        };
      });
    let answer = noop;
    answers.firstSetup = async () =>
      await new Promise((resolve) => {
        answer = () => {
          resolve(null);
        };
      });
    await settle(submit);
    await settle(agentNews);
    await settle(made);
    await settle(answer);
    expect(where()).toBe("dm-lia");
    expect(title()).toBeNull();
  });

  it("reads again when the read under way fails and something changed meanwhile", async () => {
    await show({ agentId: "lia", later: false });
    let fail = noop;
    answers.firstSetup = async () =>
      await new Promise((_resolve, reject) => {
        fail = () => {
          reject(new Error("Slow"));
        };
      });
    await settle(aiNews);
    await settle(aiNews);
    answers.firstSetup = () => null;
    await settle(fail);
    expect(title()).toBeNull();
  });

  it("reads again when something changes while an answer is on its way", async () => {
    await show({ agentId: "lia", later: false });
    let answer = noop;
    answers.firstSetup = async () =>
      await new Promise((resolve) => {
        answer = () => {
          resolve({ agentId: "lia", later: false });
        };
      });
    await settle(aiNews);
    await settle(aiNews);
    answers.firstSetup = () => null;
    await settle(answer);
    expect(title()).toBeNull();
    expect(asked("openDm")).toStrictEqual([{ agentId: "lia" }]);
  });

  it("leaves Tucano's own introduction shut, even when the settings ask for it", async () => {
    await show(null);
    const { settings } = store.getState();
    emit({
      settings: { ...settings, onboarding: { done: false } },
      type: "settings",
    });
    await settle(() => {
      root.render(<App />);
    });
    expect(document.querySelector(".splash, .intro")).toBeNull();
    expect(document.querySelector("main.main")).not.toBeNull();
  });

  it("shows nothing to whoever the server says nothing about", async () => {
    await show(null);
    expect(find("#root").textContent).toBe("");
    await settle(aiNews);
    expect(calls).toStrictEqual([]);
  });
});
