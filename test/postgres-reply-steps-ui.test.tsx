// An agent at work, at the end of the conversation or thread where its answer will be (components/ReplyRows.tsx): its
// face and name, what it is doing in the page's own words, and "thinking" where the server says nothing, or something
// this page doesn't know. Over the field, only what goes on in a thread that isn't open.
import { parseHTML } from "linkedom";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import { toAgent } from "../src/shared/agents";
import type { AgentReplyView } from "../src/shared/agents";
import { L, setLang } from "../src/shared/lang";
import type { Method, Params, Result } from "../src/shared/rpc";

type Answers = { [M in Method]?: () => Result<M> };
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
const { agentNews, setAgentAccess } =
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
const over = (): string =>
  document.querySelector(".agent-status__line")?.textContent ?? "";

const hears = async (...next: AgentReplyView[]): Promise<void> => {
  await act(async () => {
    agentNews({ conversationId: "dm", replies: next, type: "agent_replies" });
    await Promise.resolve();
  });
};

describe("an agent at work, where its answer will be", () => {
  let root: ReturnType<typeof createRoot>;
  const show = async (openThread?: string): Promise<void> => {
    await act(async () => {
      root.render(
        <>
          <div id="list">
            <ReplyRows conversationId="dm" threadId={undefined} />
          </div>
          <AgentReplyStatus
            conversationId="dm"
            {...(openThread === undefined ? {} : { openThread })}
          />
          <div id="thread">
            {openThread !== undefined && (
              <ReplyRows conversationId="dm" threadId={openThread} />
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
    ["pt", "documents", "Lendo documentos", "Desk está lendo documentos."],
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

  it("stays in the thread where it answers, and over the field only while that thread isn't open", async () => {
    await hears(reply({ threadId: "t1" }));
    expect(row()).toBeNull();
    expect(over()).toBe(L("ui.postgresAgents.writing", { name: "Desk" }));
    await show("t2");
    expect(row("#thread")).toBeNull();
    expect(over()).not.toBe("");
    await show("t1");
    expect(row()).toBeNull();
    expect(row("#thread")).not.toBeNull();
    expect(over()).toBe("");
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
