// The words of an answer while it is written, as the page shows them (components/ReplyRows.tsx): only where the
// answer goes, and never together with the message that takes their place.
import { parseHTML } from "linkedom";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import { toAgent } from "../src/shared/agents";
import type { AgentReplyView } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import type { Message } from "../src/shared/types";

const desk = toAgent(
  {
    createdAt: 1,
    handle: "desk",
    id: "a1",
    instructions: "",
    name: "Desk",
    updatedAt: 1,
    wiki: "read",
  },
  false
);
vi.mock(import("../src/renderer/src/store"), async (original) => {
  const real = await original();
  const state = (): State => ({ ...real.getState(), agents: [desk] });
  return {
    ...real,
    useStore: <T,>(select: (s: State) => T): T => select(state()),
  };
});
const { window, document } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  document,
  window,
});
const { createRoot } = await import("react-dom/client");
const {
  agentNews,
  answerCame,
  draftNews,
  onlyStepsMoved,
  setAgentAccess,
  wasDraft,
} = await import("../src/renderer/src/postgres-agents");
const { ReplyRows } = await import("../src/renderer/src/components/ReplyRows");

const reply = (more: Partial<AgentReplyView> = {}): AgentReplyView => ({
  agentId: "a1",
  conversationId: "dm",
  createdAt: 1,
  id: "r1",
  requestId: "m1",
  status: "running",
  ...more,
});
const news = (...replies: AgentReplyView[]) => ({
  conversationId: "dm",
  replies,
  type: "agent_replies" as const,
});
const answer = (more: Partial<Message> = {}): Message => ({
  at: 2,
  author: { id: "a1", kind: "agent" },
  conversationId: "dm",
  id: "m2",
  text: "Good morning, all",
  ...more,
});
const shown = (): string[] =>
  [...document.querySelectorAll(".md")].map((words) => words.textContent);
const doing = (): string =>
  document.querySelector(".steps__now")?.textContent ?? "";

const writes = (draft: string, replyId = "r1") => {
  draftNews({
    conversationId: "dm",
    draft,
    replyId,
    type: "agent_draft",
  });
};
const hears = async (what: () => void): Promise<void> => {
  await act(async () => {
    what();
    await Promise.resolve();
  });
};

describe("an answer while it is written, on the page", () => {
  let root: ReturnType<typeof createRoot>;
  const opens = async (threadId?: string): Promise<void> => {
    await act(async () => {
      root.render(<ReplyRows conversationId="dm" rootId={threadId} threads />);
      await Promise.resolve();
    });
  };

  beforeEach(() => {
    setAgentAccess({ manage: false, service: "available" });
    const at = document.querySelector("#root");
    if (at === null) {
      throw new Error("No root");
    }
    root = createRoot(at);
  });
  afterEach(() => {
    act(() => {
      root.unmount();
    });
    setAgentAccess(undefined);
  });

  it("shows the words so far, whole each time, with who writes them", async () => {
    await opens();
    await hears(() => {
      agentNews(news(reply()));
    });
    expect(shown()).toStrictEqual([]);
    await hears(() => {
      agentNews(news(reply({ draft: "Good" })));
    });
    await hears(() => {
      writes("Good morning");
      writes("Someone else's", "r2");
    });
    expect(shown()).toStrictEqual(["Good morning"]);
    expect(document.querySelector("article")?.textContent).toContain("Desk");
    expect(document.querySelectorAll("article")).toHaveLength(1);
    // A screen reader isn't told the words again each time they grow.
    expect(document.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(document.querySelector('[role="status"]')?.textContent).toBe(
      L("ui.postgresAgents.writing", { name: "Desk" })
    );
    expect(doing()).toBe(L("ui.replyRows.writing"));
    // Its model was asked again, from the start.
    await hears(() => {
      writes("");
    });
    expect(shown()).toStrictEqual([]);
    await hears(() => {
      writes("Good evening");
    });
    expect(shown()).toStrictEqual(["Good evening"]);
    // It went to look something up, or was stopped.
    await hears(() => {
      agentNews(news(reply({ step: { kind: "wiki" } })));
    });
    expect(shown()).toStrictEqual([]);
  });

  it("gives its place to the message, before the news that the reply ended", async () => {
    await opens();
    await hears(() => {
      agentNews(news(reply({ draft: "Good morning" })));
    });
    // Someone else's, and the agent's own somewhere else, take nothing's place.
    await hears(() => {
      answerCame(answer({ author: { id: "p1", kind: "person" } }));
      answerCame(answer({ author: { id: "a2", kind: "agent" } }));
      answerCame(answer({ threadId: "m0" }));
      answerCame(answer({ conversationId: "other" }));
      answerCame(answer({ text: "Here you go, Bia" }));
    });
    expect(shown()).toStrictEqual(["Good morning"]);
    expect(wasDraft("m2")).toBeFalsy();
    await hears(() => {
      answerCame(answer());
    });
    expect(shown()).toStrictEqual([]);
    expect(wasDraft("m2")).toBeTruthy();
  });

  it("gives a message to the one that was writing it, not to an older one at work", async () => {
    await opens();
    await hears(() => {
      agentNews(
        news(
          reply({ draft: "Good morning", id: "r2" }),
          reply({ step: { kind: "wiki" } })
        )
      );
      answerCame(answer());
    });
    expect(shown()).toStrictEqual([]);
    expect(document.querySelectorAll("article")).toHaveLength(1);
    expect(doing()).toBe(L("ui.replyRows.wiki"));
    expect(wasDraft("m2")).toBeTruthy();
  });

  it("never goes back to words a read brought late", async () => {
    await opens();
    await hears(() => {
      agentNews(news(reply({ draft: "Good" })));
      writes("Good morning");
      agentNews(news(reply({ draft: "Good" })));
    });
    expect(shown()).toStrictEqual(["Good morning"]);
    // One that doesn't bring them is from before the first, or from after this person lost them.
    await hears(() => {
      agentNews(news(reply()));
    });
    expect(shown()).toStrictEqual([]);
    await hears(() => {
      writes("Good morning, all");
      answerCame(answer());
      agentNews(news(reply({ draft: "Good morning" })));
    });
    expect(shown()).toStrictEqual([]);
  });

  it("keeps what it heard while its first read was on the way", async () => {
    await opens();
    await hears(() => {
      writes("Good morning");
      agentNews(news(reply({ draft: "Good" })));
    });
    expect(shown()).toStrictEqual(["Good morning"]);
    // Taken back meanwhile.
    await hears(() => {
      writes("");
      agentNews(news(reply({ draft: "Good" })));
    });
    expect(shown()).toStrictEqual([]);
  });

  it("keeps the words of a thread in it", async () => {
    await opens();
    await hears(() => {
      agentNews(news(reply({ draft: "In here", threadId: "m0" })));
    });
    expect(shown()).toStrictEqual([]);
    expect(doing()).toBe(L("ui.replyRows.writing"));
    await opens("m0");
    expect(shown()).toStrictEqual(["In here"]);
  });

  it("is no news for the inbox", () => {
    agentNews(news(reply({ draft: "Good" })));
    expect(onlyStepsMoved(news(reply({ draft: "Good morning" })))).toBeTruthy();
    expect(onlyStepsMoved(news(reply({ status: "done" })))).toBeFalsy();
  });
});
