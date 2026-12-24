// The inbox on PostgreSQL is read again when a reply changes what waits for the
// person, and not for each thing its agent goes to read (store.ts).
import { setImmediate as nextTurn } from "node:timers/promises";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentReplyView } from "../src/shared/agents";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";

const asked: Method[] = [];
let emit: (e: CoreEvent) => void = vi.fn<() => void>();
let kept: AgentReplyView[] = [];
type Answers = { [M in Method]?: () => Result<M> };
const answers: Answers = {
  agentReplies: () => kept,
  inbox: () => ({ approvals: [], questions: [] }),
};
async function fakeCall<M extends Method>(
  method: M,
  ..._params: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  asked.push(method);
  const answer: Answers[M] = answers[method];
  if (answer === undefined) {
    throw new Error(`Nothing answers ${method}`);
  }
  return await Promise.resolve(answer());
}
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  call: fakeCall,
  connect: async (apply) => {
    emit = apply;
    await Promise.resolve();
  },
}));
Object.assign(globalThis, {
  window: {
    addEventListener: vi.fn<() => void>(),
    tucano: { onNavigate: vi.fn<() => void>(), viewing: vi.fn<() => void>() },
  },
});
const { setServed } = await import("../src/renderer/src/served");
const store = await import("../src/renderer/src/store");
const { loadAgentReplies, setAgentAccess } =
  await import("../src/renderer/src/postgres-agents");
// Enough of an opening to hear the server's news: no snapshot comes.
await Promise.allSettled([store.start()]);

const running: AgentReplyView = {
  agentId: "desk",
  conversationId: "c1",
  createdAt: 1,
  id: "r1",
  requestId: "m1",
  status: "running",
};
const wiki: AgentReplyView = { ...running, step: { kind: "wiki" } };
const documents: AgentReplyView = { ...running, step: { kind: "documents" } };

const says = (...replies: AgentReplyView[]): void => {
  emit({ conversationId: "c1", replies, type: "agent_replies" });
};
const reads = (): number => asked.filter((m) => m === "inbox").length;

beforeEach(() => {
  setServed({ postgres: { methods: ["inbox", "agentReplies"] } });
  setAgentAccess({ manage: false, service: "available" });
  asked.length = 0;
});

describe("the inbox, as a reply goes on", () => {
  it("is not read again for what the agent goes to read", () => {
    says(running);
    expect(reads()).toBe(1);
    says(wiki);
    says(documents);
    expect(reads()).toBe(1);
  });

  it.each<[string, AgentReplyView]>([
    [
      "asks",
      {
        ...running,
        question: {
          choices: [],
          createdAt: 2,
          expiresAt: 9,
          id: "q1",
          messageId: "m2",
          question: "Which?",
          status: "open",
        },
        status: "done",
      },
    ],
    [
      "proposes",
      {
        ...running,
        proposal: {
          channelName: "sales",
          createdAt: 2,
          expiresAt: 9,
          id: "p1",
          state: "pending",
          status: "pending",
          tool: "create_channel",
        },
        status: "done",
      },
    ],
    ["ends", { ...running, answerId: "m2", finishedAt: 2, status: "done" }],
    ["fails", { ...running, reason: "timeout", status: "failed" }],
  ])("is read again when it %s, its step gone with it", (_what, ended) => {
    says(wiki);
    asked.length = 0;
    says(ended);
    expect(reads()).toBe(1);
  });

  it("is read again when another reply ends as one moves on", () => {
    const other: AgentReplyView = { ...running, id: "r2" };
    says(wiki, other);
    asked.length = 0;
    says(documents, { ...other, status: "cancelled" });
    expect(reads()).toBe(1);
  });

  it("is read again for the news of an end the page had read already", async () => {
    const ended: AgentReplyView = { ...running, id: "r2", status: "done" };
    says(wiki, { ...running, id: "r2" });
    asked.length = 0;
    kept = [wiki, ended];
    loadAgentReplies("c1");
    await nextTurn();
    expect(asked).toStrictEqual(["agentReplies"]);
    says(documents, ended);
    expect(reads()).toBe(1);
  });
});
