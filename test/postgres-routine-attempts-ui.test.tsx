// With the conversation open, saving or deleting a routine takes away what was offered for a run of it from before
// (docs/postgres-routines.md, "Changed while it runs"). Real page, store and event reducer, on a simulated connection.
import { parseHTML } from "linkedom";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentReplyView } from "../src/shared/agents";
import { toAgent } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type { Conversation, Routine } from "../src/shared/types";

const nothing = (): void => {
  // Not looked at here.
};
const { document, window } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  document,
  history: { replaceState: nothing },
  localStorage: { getItem: () => null, removeItem: nothing, setItem: nothing },
  location: { hash: "#/c/room", pathname: "/", search: "" },
  matchMedia: () => ({
    addEventListener: nothing,
    matches: false,
    removeEventListener: nothing,
  }),
  window,
});
Object.assign(window, {
  __TUCANO_WEB__: true,
  tucano: { onNavigate: nothing, viewing: nothing },
});

const methods: Method[] = [
  "agentReplies",
  "continueAgentReply",
  "listRoutines",
  "markRead",
  "retryAgentReply",
  "snapshot",
];
const me = { about: "", id: "me", name: "Sam", role: "admin" } as const;
const room: Conversation = {
  id: "room",
  kind: "channel",
  members: ["desk"],
  name: "news",
  people: [{ id: me.id, since: 1 }],
};
const elsewhere: Conversation = { ...room, id: "other", name: "other" };
const daily: Routine = {
  agentId: "desk",
  conversationId: room.id,
  createdAt: 1,
  enabled: true,
  id: "daily",
  name: "Daily",
  owner: me.id,
  prompt: "Sum up the open calls",
  schedule: { days: [1], time: "09:00" },
  scope: "channel",
};
const desk = toAgent(
  {
    createdAt: 1,
    handle: "desk",
    id: "desk",
    instructions: "",
    name: "Desk",
    updatedAt: 1,
    wiki: "none",
  },
  true
);
const run = (more: Partial<AgentReplyView>): AgentReplyView => ({
  agentId: "desk",
  conversationId: room.id,
  createdAt: 1,
  id: "r1",
  requestId: "m1",
  status: "failed",
  ...more,
});

// What the server says now, whenever it is asked.
let routines: Routine[] = [];
let replies: AgentReplyView[] = [];
// Everything else the opening asks for has nothing to say.
const answers = {
  agentReplies: () => replies,
  listRoutines: () => routines,
  snapshot: () => ({
    agents: [desk],
    approvals: [],
    artifacts: [],
    browsers: [],
    computers: [],
    connectors: [],
    conversations: [room, elsewhere],
    memories: [],
    messages: [],
    people: [me],
    postgres: { agents: { manage: true, service: "available" }, methods },
    routines,
    settings: {
      language: "en",
      onboarding: { done: true },
      theme: "system",
      workspaceName: "Office",
    },
    skills: [],
    you: me.id,
  }),
};
const asked: Method[] = [];
async function fakeCall<M extends Method>(
  method: M,
  ...params: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  asked.push(method);
  await Promise.resolve();
  const answer: unknown = Reflect.get(answers, method);
  // oxlint-disable-next-line typescript/no-unsafe-return -- each answer is of its own method
  return Reflect.apply(
    typeof answer === "function" ? answer : nothing,
    undefined,
    params
  );
}
let emit: (event: CoreEvent) => void = nothing;
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  call: fakeCall,
  connect: async (apply) => {
    emit = apply;
    await Promise.resolve();
  },
  disconnect: nothing,
}));

const { createRoot } = await import("react-dom/client");
const store = await import("../src/renderer/src/store");
const { AgentReplyStatus } =
  await import("../src/renderer/src/components/PostgresAgents");

const button = (key: string): Element | undefined =>
  [...document.querySelectorAll("button")].find(
    (b) => b.textContent === L(key)
  );
const changed = async (now: Routine[]): Promise<void> => {
  routines = now;
  await act(async () => {
    emit({ type: "routines_changed" });
    await Promise.resolve();
  });
};
const reads = (): number =>
  asked.filter((method) => method === "agentReplies").length;

describe("a run from before the routine was saved or deleted, with the conversation open", () => {
  let root: ReturnType<typeof createRoot>;

  beforeEach(async () => {
    routines = [daily];
    await store.start();
    const place = document.createElement("div");
    document.body.append(place);
    root = createRoot(place);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
  });

  const open = async (reply: AgentReplyView): Promise<void> => {
    replies = [reply];
    await act(async () => {
      root.render(<AgentReplyStatus conversationId={room.id} />);
      await Promise.resolve();
    });
  };
  const changes: { how: string; now: Routine[] }[] = [
    { how: "is deleted", now: [] },
    { how: "is turned off", now: [{ ...daily, enabled: false }] },
    { how: "asks for something else", now: [{ ...daily, prompt: "Other" }] },
    { how: "is saved by someone else", now: [{ ...daily, owner: "ana" }] },
    { how: "is another agent's", now: [{ ...daily, agentId: "help" }] },
    {
      how: "posts to another conversation",
      now: [{ ...daily, conversationId: elsewhere.id }],
    },
  ];
  const ends = [
    {
      key: "ui.conversation.tryAgain",
      reply: run({ reason: "timeout" }),
      what: "Try again",
    },
    {
      key: "ui.conversation.continue",
      reply: run({ status: "done", truncated: true }),
      what: "Continue",
    },
  ];

  it.each(
    changes.flatMap((change) => ends.map((end) => ({ ...change, ...end })))
  )(
    "no longer offers $what once the routine $how",
    async ({ key, now, reply }) => {
      await open(reply);
      expect(button(key)).toBeDefined();
      replies = [{ ...reply, attemptUnavailable: true }];
      await changed(now);
      expect(button(key)).toBeUndefined();
    }
  );

  it("asks for nothing again when what changed says nothing of its runs", async () => {
    const other = { ...daily, conversationId: elsewhere.id, id: "weekly" };
    routines = [daily, other];
    await store.start();
    await open(run({ reason: "timeout" }));
    const before = reads();
    // Its next time and last run, its name, one of another conversation, and the same list read again.
    await changed([{ ...daily, lastAt: 5, name: "Calls", nextAt: 9 }, other]);
    await changed([daily, { ...other, enabled: false }]);
    await changed([daily]);
    expect(reads()).toBe(before);
    expect(button("ui.conversation.tryAgain")).toBeDefined();
  });
});
