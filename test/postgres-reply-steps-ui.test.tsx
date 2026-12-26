// An agent at work, at the end of the conversation or thread where its answer will be (components/ReplyRows.tsx): its
// face and name, what it is doing in the page's own words, and "thinking" where the server says nothing, or something
// this page doesn't know. One for a thread that isn't open shows in the conversation, with the way there.
import { parseHTML } from "linkedom";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import { toAgent } from "../src/shared/agents";
import type { AgentReplyView } from "../src/shared/agents";
import { L, setLang } from "../src/shared/lang";
import type { Method, Params, Result } from "../src/shared/rpc";
import type { Message } from "../src/shared/types";

type Answers = {
  [M in Method]?: () => Result<M> | Promise<Result<M>>;
};
let answers: Answers = {};
async function fakeCall<M extends Method>(
  method: M,
  ..._params: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  const answer: Answers[M] = answers[method];
  if (answer === undefined) {
    throw new Error(`Nothing answers ${method}`);
  }
  return await Promise.resolve(answer());
}
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  call: fakeCall,
}));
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
const { setServed } = await import("../src/renderer/src/served");
const { agentNews, answerCame, loadAgentReplies, setAgentAccess } =
  await import("../src/renderer/src/postgres-agents");
const { AgentReplyStatus } =
  await import("../src/renderer/src/components/PostgresAgents");
const { ReplyRows } = await import("../src/renderer/src/components/ReplyRows");

const reply = (more: object = {}): AgentReplyView => ({
  agentId: "a1",
  conversationId: "dm",
  createdAt: Date.now(),
  id: "r1",
  requestId: "m1",
  status: "running",
  ...more,
});
const row = (within = "#list"): Element | null =>
  document.querySelector(`${within} .msg`);
const doing = (): string =>
  row()?.querySelector(".steps__now")?.textContent ?? "";
const heard = (): string =>
  row()?.querySelector('[role="status"]')?.textContent ?? "";

const hears = async (...next: AgentReplyView[]): Promise<void> => {
  await act(async () => {
    agentNews({ conversationId: "dm", replies: next, type: "agent_replies" });
    await Promise.resolve();
  });
};

const ways = (): (string | undefined)[] =>
  [...document.querySelectorAll("#list .msg")].map((r) =>
    [...r.querySelectorAll("button")]
      .map((b) => b.textContent.trim())
      .find((words) => words === L("ui.conversation.viewThread"))
  );
const answer = (more: object = {}): Message => ({
  at: Date.now(),
  author: { id: "a1", kind: "agent" },
  conversationId: "dm",
  id: "m2",
  text: "Here it is",
  ...more,
});
const comes = async (message: Message): Promise<void> => {
  await act(async () => {
    answerCame(message);
    await Promise.resolve();
  });
};

// What is left to do about a reply, over the field.
const lineOver = (): string =>
  document.querySelector(".agent-status__line")?.textContent ?? "";

describe("an agent at work, where its answer will be", () => {
  let root: ReturnType<typeof createRoot>;
  const show = async (openThread?: string): Promise<void> => {
    await act(async () => {
      root.render(
        <>
          <div id="list">
            <ReplyRows conversationId="dm" threadOpen={openThread} threads />
          </div>
          <AgentReplyStatus conversationId="dm" />
          <div id="thread">
            {openThread !== undefined && (
              <ReplyRows conversationId="dm" rootId={openThread} threads />
            )}
          </div>
        </>
      );
      await Promise.resolve();
    });
  };

  beforeEach(async () => {
    setServed({
      postgres: { methods: ["snapshot", "sendMessage", "agentReplies"] },
    });
    setAgentAccess({ manage: false, service: "available" });
    answers = { agentReplies: () => [reply()] };
    const at = document.querySelector("#root");
    if (at === null) {
      throw new Error("No root");
    }
    root = createRoot(at);
    await show();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    setServed({});
    setAgentAccess(undefined);
    setLang("en");
  });

  it("shows whose answer it is, for how long, and nothing over the field", async () => {
    await hears(reply({ createdAt: Date.now() - 12_300 }));
    expect(row()?.querySelector(".avatar.is-busy")).not.toBeNull();
    expect(row()?.querySelector(".msg__author")?.textContent).toBe("Desk");
    expect(doing()).toBe(L("ui.conversation.thinking"));
    expect(row()?.querySelector(".steps__elapsed")?.textContent).toMatch(
      /^1[2-9]s$/u
    );
    expect(document.querySelector(".agent-status")).toBeNull();
    // A server that doesn't take the stop.
    expect(row()?.querySelector("button")).toBeNull();
  });

  it.each([
    ["en", "wiki", "Reading the wiki", "Desk is reading the wiki."],
    ["en", "documents", "Reading documents", "Desk is reading documents."],
    ["en", "skills", "Reading a skill", "Desk is reading a skill."],
    [
      "en",
      "memories",
      "Looking through memories",
      "Desk is looking through memories.",
    ],
    [
      "en",
      "threads",
      "Reading earlier threads",
      "Desk is reading earlier threads.",
    ],
    ["en", "file", "Writing the file", "Desk is writing the file."],
    ["en", "computer", "Running code", "Desk is running code on its computer."],
    ["en", "web", "Reading a page", "Desk is reading a web page."],
    ["en", "search", "Searching the web", "Desk is searching the web."],
    ["pt", "documents", "Lendo documentos", "Desk está lendo documentos."],
    ["pt", "search", "Pesquisando na web", "Desk está pesquisando na web."],
    ["pt", "file", "Escrevendo o arquivo", "Desk está escrevendo o arquivo."],
    [
      "pt",
      "computer",
      "Executando código",
      "Desk está executando código no computador.",
    ],
    ["tr", "documents", "Belgeleri okuyor", "Desk belgeleri okuyor."],
  ] as const)(
    "says in %s that it reads %s, with its name for a screen reader",
    async (lang, kind, words, sentence) => {
      setLang(lang);
      await hears(reply({ step: { kind } }));
      expect(doing()).toBe(words);
      expect(heard()).toBe(sentence);
    }
  );

  it("says over the field what a stopped answer had searched for, as no message will", async () => {
    setServed({
      postgres: { methods: ["snapshot", "agentReplies", "retryAgentReply"] },
    });
    await hears(reply({ finishedAt: 2, status: "cancelled" }));
    expect(lineOver()).toContain(
      L("ui.postgresAgents.stopped", { name: "Desk" })
    );
    expect(lineOver()).not.toContain("Exa");
    await hears(
      reply({
        finishedAt: 2,
        status: "cancelled",
        webSearches: ["team plans", "yearly prices"],
      })
    );
    const went = L("ui.postgresAgents.stoppedSearched", {
      searches: "“team plans”, “yearly prices”",
      service: "Exa",
    });
    expect(lineOver()).toContain(went);
    // Also when it can't be asked for again, until it is put away.
    const over = { attemptUnavailable: true, finishedAt: 2 } as const;
    await hears(
      reply({
        ...over,
        status: "cancelled",
        webSearches: ["team plans", "yearly prices"],
      })
    );
    expect(lineOver()).toContain(went);
    await hears(reply({ ...over, status: "cancelled" }));
    expect(lineOver()).toBe("");
  });

  it("names the service in use, and keeps to thinking for anything it doesn't know", async () => {
    await hears(
      reply({ step: { kind: "service", name: "{name} <b>CRM</b>" } })
    );
    expect(doing()).toBe("Using {name} <b>CRM</b>");
    expect(heard()).toBe("Desk is using {name} <b>CRM</b>.");
    await hears(reply({ step: { kind: "toString" } }));
    expect(doing()).toBe(L("ui.conversation.thinking"));
    expect(heard()).toBe(L("ui.postgresAgents.writing", { name: "Desk" }));
    // Whatever it was doing, the answer that ended says nothing here.
    await hears(reply({ status: "done", step: { kind: "wiki" } }));
    expect(row()).toBeNull();
    expect(document.querySelector(".agent-status")).toBeNull();
  });

  it("says who waits in the queue and who may stay quiet, whoever was asked first ahead", async () => {
    await hears(
      reply({ id: "r3", picked: "lead", reading: true }),
      reply({ id: "r2", status: "pending" }),
      reply()
    );
    expect(
      [...document.querySelectorAll("#list .steps__now")].map(
        (e) => e.textContent
      )
    ).toStrictEqual([
      L("ui.conversation.thinking"),
      L("ui.replyRows.queued"),
      L("ui.replyRows.considering"),
    ]);
  });

  it("shows in the channel with the way to its thread, and only in the thread once that is open", async () => {
    await hears(reply({ threadId: "t1" }), reply({ id: "r0" }));
    expect(ways()).toStrictEqual([undefined, L("ui.conversation.viewThread")]);
    await show("t2");
    expect(ways()).toHaveLength(2);
    expect(row("#thread")).toBeNull();
    await show("t1");
    expect(ways()).toStrictEqual([undefined]);
    expect(row("#thread .reply-rows")).not.toBeNull();
    expect(row("#thread")?.textContent).not.toContain(
      L("ui.conversation.viewThread")
    );
  });

  it("goes as the answer comes, before the news, and comes back if that answered someone else", async () => {
    answers = { agentReplies: () => [reply({ status: "done" })] };
    await comes(answer({ author: { id: "me", kind: "person" } }));
    await comes(answer({ author: { id: "a2", kind: "agent" } }));
    await comes(answer({ threadId: "t1" }));
    expect(row()).not.toBeNull();
    act(() => {
      answerCame(answer());
    });
    expect(row()).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    expect(row()).toBeNull();

    // One that failed at once: the page never heard that it began.
    await hears(reply({ status: "pending" }));
    await comes(answer());
    expect(row()).toBeNull();

    await hears(reply({ id: "r2" }));
    answers = { agentReplies: () => [reply({ id: "r2" })] };
    await comes(answer({ id: "m3" }));
    expect(row()).not.toBeNull();
  });

  it("shows no agent while the AI chooses who answers, nor takes another's message for its end", async () => {
    // The reply holds one of those it may choose.
    await hears(reply({ picked: "choosing", reading: true }));
    expect(doing()).toBe(L("ui.replyRows.choosing"));
    expect(heard()).toBe(L("ui.channelAnswers.choosing"));
    expect(row()?.querySelector(".avatar, .msg__author")).toBeNull();
    expect(row()?.textContent).not.toContain("Desk");
    answers = {
      agentReplies: () => [reply({ picked: "choosing", reading: true })],
    };
    act(() => {
      answerCame(answer());
    });
    expect(row()).not.toBeNull();
    // Chosen: it has a face and a name from here on.
    await hears(reply({ picked: "auto", reading: true }));
    expect(row()?.querySelector(".msg__author")?.textContent).toBe("Desk");
    expect(doing()).toBe(L("ui.replyRows.considering"));
  });

  it("stays gone when a read asked before the answer says it is still at work", async () => {
    let old: (list: AgentReplyView[]) => void = vi.fn<() => void>();
    answers = {
      // oxlint-disable-next-line promise/avoid-new -- the read answers when the test says
      agentReplies: async () =>
        await new Promise((resolve) => {
          old = resolve;
        }),
    };
    loadAgentReplies("dm");
    answers = { agentReplies: () => [reply({ status: "done" })] };
    await comes(answer());
    expect(row()).toBeNull();
    await act(async () => {
      old([reply()]);
      await Promise.resolve();
    });
    expect(row()).toBeNull();
  });

  it("goes when the server can't answer any more", async () => {
    expect(row()).not.toBeNull();
    await act(async () => {
      agentNews({
        access: { manage: false, service: "unavailable" },
        type: "agent_access",
      });
      await Promise.resolve();
    });
    expect(row()).toBeNull();
  });
});
