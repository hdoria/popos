// The line over the field while an agent works (components/PostgresAgents.tsx): what it went to read, in the page's own
// words, and "writing" where the server says nothing, or something this page doesn't know.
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

const reply = (more: object = {}): AgentReplyView => ({
  agentId: "a1",
  conversationId: "dm",
  createdAt: 1,
  id: "r1",
  requestId: "m1",
  status: "running",
  ...more,
});
const line = (): string =>
  document.querySelector(".agent-status__line")?.textContent ?? "";

const hears = async (next: AgentReplyView): Promise<void> => {
  await act(async () => {
    agentNews({ conversationId: "dm", replies: [next], type: "agent_replies" });
    await Promise.resolve();
  });
};

describe("what an agent is doing, over the field", () => {
  let root: ReturnType<typeof createRoot>;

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
    await act(async () => {
      root.render(<AgentReplyStatus conversationId="dm" />);
      await Promise.resolve();
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    setServed({});
    setAgentAccess(undefined);
    setLang("en");
  });

  it.each([
    ["en", "wiki", "Desk is reading the wiki."],
    ["en", "documents", "Desk is reading documents."],
    ["en", "skills", "Desk is reading a skill."],
    ["en", "memories", "Desk is looking through memories."],
    ["en", "threads", "Desk is reading earlier threads."],
    ["en", "file", "Desk is writing the file."],
    ["pt", "documents", "Desk está lendo documentos."],
    ["pt", "file", "Desk está escrevendo o arquivo."],
    ["tr", "documents", "Desk belgeleri okuyor."],
  ] as const)("says in %s what it is at: %s", async (lang, kind, words) => {
    setLang(lang);
    await hears(reply({ step: { kind } }));
    expect(line()).toBe(words);
  });

  it("names the service in use, and keeps to writing for anything it doesn't know", async () => {
    const writing = L("ui.postgresAgents.writing", { name: "Desk" });
    expect(line()).toBe(writing);
    await hears(
      reply({ step: { kind: "service", name: "{name} <b>CRM</b>" } })
    );
    expect(line()).toBe("Desk is using {name} <b>CRM</b>.");
    await hears(reply({ step: { kind: "toString" } }));
    expect(line()).toBe(writing);
    // Whatever it was doing, the answer that ended says nothing here.
    await hears(reply({ status: "done", step: { kind: "wiki" } }));
    expect(document.querySelector(".agent-status")).toBeNull();
  });
});
