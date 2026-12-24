// The card that receives someone an invite just brought
// (src/renderer/src/components/ArrivalCard.tsx), with the real store over a
// server of the test's own. The whole way through it is
// test/postgres-web-first-setup-ui.test.ts.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import { toAgent } from "../src/shared/agents";
import type { Arrival } from "../src/shared/arrival";
import { guestOf } from "../src/shared/arrival";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type { Agent, Conversation, Message, Role } from "../src/shared/types";

const noop = (): void => {};
const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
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
let answers: { [M in Method]?: () => Result<M> | Promise<Result<M>> } = {};
async function fakeCall<M extends Method>(
  method: M,
  ...[p]: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  calls.push([method, p]);
  const answer: (typeof answers)[M] = answers[method];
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
const { ArrivalCard, useArrivalNews } =
  await import("../src/renderer/src/components/ArrivalCard");
const { setServed } = await import("../src/renderer/src/served");
const store = await import("../src/renderer/src/store");

const agent = (id: string): Agent =>
  toAgent(
    {
      archived: false,
      createdAt: 1,
      effort: "low",
      handle: id,
      id,
      instructions: "",
      name: id[0]?.toUpperCase() + id.slice(1),
      updatedAt: 1,
      wiki: "none",
    },
    false
  );
const AGENTS = ["lia", "caio", "nina", "davi", "rui"].map((id) => agent(id));
const CHANNELS: Conversation[] = ["general", "sales"].map((id) => ({
  id,
  kind: "channel",
  members: [],
  name: id,
}));

let root: Root;
const settle = async (what: () => void): Promise<void> => {
  await act(async () => {
    what();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
};
const Page = ({ id }: { id: string }): ReactNode => {
  useArrivalNews();
  return <ArrivalCard conversationId={id} />;
};
const show = async (
  arrival: Arrival | undefined,
  {
    channel = "general",
    conversations = CHANNELS,
    inviter = "owner",
    service = "available",
  }: {
    channel?: string;
    conversations?: Conversation[];
    inviter?: Role;
    service?: "available" | "unavailable";
  } = {}
): Promise<void> => {
  const snapshot = postgresSnapshot(
    {
      agents: AGENTS,
      boardReplies: [],
      conversations,
      former: [],
      managesAgents: false,
      messages: [],
      pendingDms: [],
      people: [
        { about: "", id: "boss", name: "Ana Prado", role: "owner" },
        { about: "", id: "rita", name: "Rita Reis", role: inviter },
        { about: "", id: "me", name: "Bia Lima", role: "member" },
      ],
      you: "me",
    },
    {
      agents: { manage: false, service },
      installation: "Team",
      methods: ["arrival", "endArrival", "openDm", "openPair", "firstSetup"],
      name: "Bia Lima",
      prefs: { language: "en" },
    }
  );
  if (snapshot.postgres !== undefined && arrival !== undefined) {
    snapshot.postgres.arrival = arrival;
  }
  answers = {
    arrival: () => arrival ?? null,
    endArrival: noop,
    openDm: () => "dm",
    openPair: () => "pair",
    snapshot: () => snapshot,
  };
  await store.start();
  await settle(() => {
    root.render(<Page id={channel} />);
  });
  calls.length = 0;
};
const buttons = (): (string | null)[] =>
  [...document.querySelectorAll("button")].map(
    (b) => b.getAttribute("aria-label") ?? b.textContent
  );
const click = async (name: string): Promise<void> => {
  const button = [...document.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === name
  );
  if (button === undefined) {
    throw new Error(`no button ${name}`);
  }
  await settle(() => {
    button.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
};
const words = (): string =>
  document.querySelector(".arrival-card")?.textContent ?? "";
const says = (author: Message["author"]): CoreEvent => ({
  message: { at: 2, author, conversationId: "sales", id: "m1", text: "Oi" },
  type: "message",
});

describe("the card that receives someone invited", () => {
  beforeEach(() => {
    const at = document.querySelector("#root");
    if (at === null) {
      throw new Error("nowhere to draw");
    }
    root = createRoot(at);
  });
  afterEach(async () => {
    await settle(() => {
      root.unmount();
    });
    setServed({});
  });

  it("names who invited them, and opens the conversation of an agent that answers them", async () => {
    await show({ agentIds: ["caio", "lia"], byId: "rita" });
    expect(words()).toContain("Welcome, Bia");
    expect(words()).toContain("Rita Reis invited you.");
    expect(buttons()).toStrictEqual([
      "Chat with Caio",
      "Chat with Lia",
      "Say hi to Rita Reis",
      "Close",
    ]);
    await click("Chat with Lia");
    expect(calls[0]).toStrictEqual(["openDm", { agentId: "lia" }]);
    // Going to the conversation isn't an end: they may come back to choose.
    expect(store.getState().arrival).not.toBeNull();
  });

  it("shows four agents and says where the others are", async () => {
    await show({ agentIds: AGENTS.map((a) => a.id) });
    expect(buttons()).toHaveLength(5);
    expect(words()).toContain("The other agents are in the sidebar.");
    expect(words()).not.toContain("invited you");
  });

  it("points to whoever runs the installation when no agent answers", async () => {
    await show({ agentIds: [], byId: "rita" }, { inviter: "member" });
    expect(words()).toContain("No agent answers you yet.");
    expect(buttons()).toStrictEqual(["Talk to Ana Prado", "Close"]);
    await click("Talk to Ana Prado");
    expect(calls[0]).toStrictEqual(["openPair", { personId: "boss" }]);
  });

  it("points to who invited them when that person can do something about it", async () => {
    await show({ agentIds: [], byId: "rita" }, { inviter: "admin" });
    expect(buttons()).toStrictEqual(["Talk to Rita Reis", "Close"]);
  });

  it("offers no agent while none answers on this server", async () => {
    await show({ agentIds: ["lia"] }, { service: "unavailable" });
    expect(buttons()).toStrictEqual(["Talk to Ana Prado", "Close"]);
  });

  it("is only over the first channel, and only for whoever the server says", async () => {
    await show({ agentIds: ["lia"] }, { channel: "sales" });
    expect(words()).toBe("");
    await show(undefined);
    expect(words()).toBe("");
  });

  it("is over no private conversation of someone who sees no channel", async () => {
    const dm: Conversation = {
      id: "dm",
      kind: "dm",
      members: ["lia"],
      name: "",
    };
    const pair: Conversation = {
      id: "pair",
      kind: "channel",
      members: [],
      name: "",
      pair: true,
    };
    for (const only of [dm, pair]) {
      // oxlint-disable-next-line no-await-in-loop -- one page at a time
      await show(
        { agentIds: ["lia"] },
        { channel: only.id, conversations: [only] }
      );
      expect(words()).toBe("");
    }
  });

  it("goes away for good when closed, even if the server refuses", async () => {
    await show({ agentIds: ["lia"] });
    answers.endArrival = () => {
      throw new Error("refused");
    };
    await click("Close");
    expect(words()).toBe("");
    expect(calls).toStrictEqual([["endArrival", undefined]]);
  });

  it("goes away when they write anywhere, not when someone else does", async () => {
    await show({ agentIds: ["lia"] });
    await settle(() => {
      emit(says({ id: "boss", kind: "person" }));
    });
    expect(words()).not.toBe("");
    expect(calls).toStrictEqual([]);
    await settle(() => {
      emit(says({ id: "me", kind: "person" }));
    });
    expect(words()).toBe("");
    expect(calls).toStrictEqual([["endArrival", undefined]]);
  });

  it("reads once more, not once for each agent, when a change of access brings them all", async () => {
    await show({ agentIds: ["lia"] });
    let answer = noop;
    answers.arrival = async () =>
      await new Promise((resolve) => {
        answer = () => {
          resolve({ agentIds: ["caio"] });
        };
      });
    const news = async (id: string): Promise<void> => {
      await settle(() => {
        emit({ agent: agent(id), type: "agent" });
      });
    };
    await news("lia");
    await news("caio");
    await news("nina");
    expect(calls).toHaveLength(1);
    await settle(answer);
    await settle(answer);
    expect(calls).toHaveLength(2);
    expect(buttons()).toContain("Chat with Caio");
  });

  it("still reads what changed during a read that failed", async () => {
    await show({ agentIds: ["lia"] });
    const toasts = store.getState().toasts.length;
    let fail = noop;
    answers.arrival = async () =>
      await new Promise((_resolve, reject) => {
        fail = () => {
          reject(new Error("The database is away"));
        };
      });
    await settle(() => {
      emit({ type: "ai" });
    });
    await settle(() => {
      emit({ type: "ai" });
    });
    answers.arrival = () => ({ agentIds: ["caio"] });
    await settle(fail);
    expect(calls).toHaveLength(2);
    expect(buttons()).toContain("Chat with Caio");
    expect(store.getState().toasts).toHaveLength(toasts);
  });

  it("reads again who answers when an AI comes, and never opens again once closed", async () => {
    await show({ agentIds: [] });
    answers.arrival = () => ({ agentIds: ["lia"] });
    await settle(() => {
      emit({ type: "ai" });
    });
    expect(buttons()).toContain("Chat with Lia");
    // The same agent, answering through another AI.
    answers.arrival = () => ({ agentIds: [] });
    await settle(() => {
      emit({ agent: agent("lia"), type: "agent" });
    });
    expect(words()).toContain("No agent answers you yet.");
    let answer = noop;
    answers.arrival = async () =>
      await new Promise((resolve) => {
        answer = () => {
          resolve({ agentIds: ["caio"] });
        };
      });
    await settle(() => {
      emit({ type: "ai" });
    });
    await click("Close");
    await settle(answer);
    expect(words()).toBe("");
  });
});

describe(guestOf, () => {
  it("reads only what joining left, whatever else is there", () => {
    expect(
      guestOf({ onboarding: { guest: { at: 1, byId: "ana" } } })
    ).toStrictEqual({ byId: "ana" });
    expect(guestOf({ onboarding: { guest: { byId: 7 } } })).toStrictEqual({
      byId: undefined,
    });
    for (const prefs of [
      null,
      "x",
      {},
      { onboarding: null },
      { onboarding: { guest: "x" } },
      { onboarding: { guest: { byId: "ana", landed: true } } },
    ]) {
      expect(guestOf(prefs)).toBeNull();
    }
  });
});
