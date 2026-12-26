// What an agent proposed, decided in "For you" (docs/postgres-agents.md, Inbox): the real page, conversation, sidebar's
// count and store, with the server replaced at the RPC boundary.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import type { AgentReplyView } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type { ToolProposalView } from "../src/shared/tool-approvals";
import type { Agent, Inbox } from "../src/shared/types";

const noop = (): void => {};
const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(document, { oninput: null });
Object.assign(window, { tucano: { onNavigate: noop, viewing: noop } });
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  ResizeObserver: class {
    observe = noop;
    unobserve = noop;
    disconnect = noop;
  },
  cancelAnimationFrame: clearTimeout,
  document,
  localStorage: { getItem: () => null, removeItem: noop, setItem: noop },
  matchMedia: () => ({
    addEventListener: noop,
    matches: false,
    removeEventListener: noop,
  }),
  requestAnimationFrame: (paint: (at: number) => void) =>
    setTimeout(paint, 0, 0),
  window,
});
// linkedom keeps no focus: what was given it. The page has it otherwise, as in a browser once a button goes.
const focusing = vi.fn<() => void>();
window.HTMLElement.prototype.focus = focusing;
Object.defineProperty(document, "activeElement", {
  configurable: true,
  get: () => document.body,
});

type Listed = NonNullable<Inbox["toolProposals"]>[number];
type Channel = Extract<ToolProposalView, { tool: "create_channel" }>;
type Service = Extract<ToolProposalView, { tool: "service_propose" }>;

const FAR = Number.MAX_SAFE_INTEGER;
// The page remembers what was closed for as long as it is open, which here is the whole file: each test has its own ids.
let run = 0;
const own = (id: string) => `${id}-${run}`;
const channel = (
  id: string,
  createdAt: number,
  more: Partial<Channel> = {}
): Channel => ({
  channelName: `room-of-${id}`,
  createdAt,
  expiresAt: FAR,
  id: own(id),
  state: "pending",
  status: "pending",
  tool: "create_channel",
  ...more,
});
const made = (id: string, createdAt: number): Channel =>
  channel(id, createdAt, {
    channelId: `c-${id}`,
    result: "done",
    state: "approved",
    status: "done",
  });
const refused = (id: string, createdAt: number): Channel =>
  channel(id, createdAt, { state: "refused", status: "refused" });
const issue = (more: Partial<Service> = {}): Service => ({
  arguments: '{ "title": "Pears" }',
  call: "create_issue",
  createdAt: 1,
  expiresAt: FAR,
  id: own("p1"),
  service: "Tracker",
  state: "pending",
  status: "pending",
  tool: "service_propose",
  ...more,
});

const desk: Agent = {
  archived: false,
  color: "sky",
  computer: false,
  effort: "low",
  grants: {},
  handle: "desk",
  id: "desk",
  instructions: "",
  limit: 0,
  memory: "auto",
  modelId: "sonnet",
  name: "Desk",
  role: "",
  used: 0,
};
const methods: Method[] = ["inbox", "agentReplies", "decideApproval"];

let emit: (e: CoreEvent) => void = noop;
let snapshot: Result<"snapshot">;
// What the server has by now, for a page that asks.
let waiting: Inbox = { approvals: [], questions: [] };
const proposed = new Map<string, AgentReplyView[]>();
const replies =
  vi.fn<(asked: Params<"agentReplies">) => Promise<AgentReplyView[]>>();
const decided = vi.fn<(asked: Params<"decideApproval">) => Promise<void>>();
const inbox = vi.fn<() => Promise<Inbox>>();
type Answers = {
  [M in Method]?: (params: Params<M>) => Promise<Result<M>>;
};
const answers: Answers = {
  agentReplies: replies,
  decideApproval: decided,
  inbox: async () => await inbox(),
  snapshot: async () => await Promise.resolve(snapshot),
};
vi.mock(import("../src/renderer/src/rpc"), () => ({
  call: async <M extends Method>(
    method: M,
    ...[params]: Params<M> extends undefined ? [] : [Params<M>]
  ): Promise<Result<M>> => {
    const answer: Answers[M] = answers[method];
    if (answer === undefined) {
      throw new Error(`Nothing answers ${method}`);
    }
    return await answer(params!);
  },
  connect: async (apply: typeof emit) => {
    emit = apply;
    await Promise.resolve();
  },
  disconnect: noop,
}));
const { createRoot } = await import("react-dom/client");
const { InboxPage } = await import("../src/renderer/src/components/Pages");
const { AgentReplyStatus } =
  await import("../src/renderer/src/components/PostgresAgents");
const store = await import("../src/renderer/src/store");

const inboxOf = (...proposals: Listed[]): Inbox => ({
  approvals: [],
  questions: [],
  ...(proposals.length > 0 ? { toolProposals: proposals } : {}),
});
const listed = (proposal: ToolProposalView, conversationId = "dm"): Listed => ({
  agentId: "desk",
  conversationId,
  proposal,
});
const reply = (
  proposal: ToolProposalView,
  conversationId = "dm"
): AgentReplyView => ({
  agentId: "desk",
  conversationId,
  createdAt: proposal.createdAt,
  id: `r-${proposal.id}`,
  proposal,
  requestId: `m-${proposal.id}`,
  status: "done",
});

let root: Root;
beforeEach(() => {
  run += 1;
  focusing.mockReset();
  inbox
    .mockReset()
    .mockImplementation(async () => await Promise.resolve(waiting));
  proposed.clear();
  replies
    .mockReset()
    .mockImplementation(
      async ({ conversationId }) =>
        await Promise.resolve(proposed.get(conversationId) ?? [])
    );
  decided.mockReset().mockResolvedValue();
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
});

const go = async (page: React.ReactNode) => {
  await act(async () => {
    root.render(page);
  });
};
// "For you" just opened, with these waiting.
async function opened(...proposals: Listed[]) {
  waiting = inboxOf(...proposals);
  for (const { conversationId, proposal } of proposals) {
    proposed.set(conversationId, [
      reply(proposal, conversationId),
      ...(proposed.get(conversationId) ?? []),
    ]);
  }
  snapshot = {
    ...postgresSnapshot(
      {
        agents: [desk],
        boardReplies: [],
        conversations: [
          { id: "room", kind: "channel", members: ["desk"], name: "planning" },
          {
            id: "dm",
            kind: "dm",
            members: ["desk"],
            name: "desk",
            owner: "me",
          },
        ],
        former: [],
        managesAgents: false,
        messages: [],
        pendingDms: [],
        people: [{ about: "", id: "me", name: "Alex", role: "member" }],
        you: "me",
      },
      {
        agents: { manage: false, service: "available" },
        installation: "Team",
        methods,
        name: "Alex",
        prefs: { language: "en" },
      }
    ),
    inbox: waiting,
  };
  await act(async () => {
    await store.start();
  });
  await act(async () => {
    store.navigate({ kind: "approvals" });
  });
  await go(<InboxPage />);
}
const cards = () =>
  [...document.querySelectorAll<HTMLElement>("[data-proposal]")].map((card) =>
    card.dataset.proposal?.replace(`-${run}`, "")
  );
const card = (id: string) =>
  document.querySelector<HTMLElement>(`[data-proposal="${own(id)}"]`);
const outcome = (id: string) =>
  card(id)?.querySelector(".approval__decided")?.textContent;
const text = () => document.body.textContent ?? "";
const heading = () => document.querySelector(".caps-title")?.textContent;
const counted = (approvalsCount: number) =>
  L("ui.pages.approvalsApprovalscount", { approvalsCount });
const closing = () => [
  ...document.querySelectorAll<HTMLElement>(
    `button[aria-label="${L("ui.postgresAgents.dismiss")}"]`
  ),
];
const click = async (el: HTMLElement | null | undefined) => {
  await act(async () => {
    el!.click();
  });
};
const decide = async (id: string, how: "approved" | "refused" = "approved") => {
  await click(
    card(id)?.querySelector<HTMLElement>(
      how === "approved" ? ".approval__approve" : ".approval__refuse-btn"
    )
  );
  expect(decided).toHaveBeenLastCalledWith({ decision: how, id: own(id) });
};
const news = async (e: CoreEvent) => {
  await act(async () => {
    emit(e);
  });
};
// The server's news of a conversation, with what still waits by then: the page reads that list again.
const hear = async (
  conversationId: string,
  said: ToolProposalView[],
  ...still: Listed[]
) => {
  waiting = inboxOf(...still);
  const list = said.map((p) => reply(p, conversationId));
  proposed.set(conversationId, list);
  await news({ conversationId, replies: list, type: "agent_replies" });
};
const doneWithLink = (id: string) =>
  `${L("ui.toolApprovals.done", { name: `room-of-${id}` })} ${L("ui.toolApprovals.open", { name: `room-of-${id}` })}`;
// In the language of the page, which is known once it opens.
const nothingWaits = () => L("ui.pages.nothingWaitingForYou");

describe("a proposal decided in For you", () => {
  it("says how it ended, with what it made to open, until they close it", async () => {
    const other = listed(channel("p2", 2), "room");
    await opened(listed(channel("p1", 1)), other);
    await decide("p1");
    await hear("dm", [made("p1", 1)], other);
    expect(cards()).toStrictEqual(["p1", "p2"]);
    expect(outcome("p1")).toBe(doneWithLink("p1"));
    expect(card("p1")?.querySelector(".approval__actions")).toBeNull();
    // The other waits as it did, and only what has ended is theirs to close.
    expect(outcome("p2")).toBe("");
    expect(card("p2")?.querySelector(".approval__approve")).not.toBeNull();
    expect(closing()).toHaveLength(1);

    await click(closing()[0]);
    expect(cards()).toStrictEqual(["p2"]);
    await hear("dm", [made("p1", 1)], other);
    expect(cards()).toStrictEqual(["p2"]);
  });

  it("stays closed while the list that no longer has it is on its way", async () => {
    await opened(listed(channel("p1", 1)));
    await decide("p1");
    // It never comes.
    inbox.mockReturnValue(new Promise(noop));
    await hear("dm", [made("p1", 1)]);
    await click(closing()[0]);
    expect(cards()).toStrictEqual([]);
    expect(text()).toContain(nothingWaits());
  });

  it("opens what it made", async () => {
    await opened(listed(channel("p1", 1)));
    await decide("p1");
    await hear("dm", [made("p1", 1)]);
    await click(
      card("p1")?.querySelector<HTMLElement>(".approval__decided button")
    );
    expect(store.getState().view).toMatchObject({
      id: "c-p1",
      kind: "conversation",
    });
  });

  it.each([
    [
      "refused",
      { state: "refused", status: "refused" },
      "ui.toolApprovals.refused",
    ],
    [
      "failed",
      { result: "not_run", state: "approved", status: "failed" },
      "ui.toolApprovals.failed",
    ],
    [
      "expired meanwhile",
      { state: "expired", status: "expired" },
      "ui.toolApprovals.expired",
    ],
  ] as const)("says so when it was %s", async (_how, end, words) => {
    await opened(listed(channel("p1", 1)));
    await decide("p1", end.status === "refused" ? "refused" : "approved");
    await hear("dm", [channel("p1", 1, end)]);
    expect(outcome("p1")).toBe(L(words));
  });

  it("says a call to a service is running, and then how it ended", async () => {
    await opened(listed(issue()));
    await decide("p1");
    await hear("dm", [issue({ state: "approved", status: "running" })]);
    expect(outcome("p1")).toBe(L("ui.toolApprovals.serviceRunning"));
    // Its result is still to come: nothing to close, and nothing that waits for them.
    expect(closing()).toHaveLength(0);
    expect(heading()).toBe(L("ui.pages.approvals"));
    await hear("dm", [issue({ state: "approved", status: "unknown" })]);
    expect(outcome("p1")).toBe(L("ui.toolApprovals.serviceUnknown"));
    expect(closing()).toHaveLength(1);
  });

  it("counts only what still waits", async () => {
    const other = listed(channel("p2", 2));
    await opened(listed(channel("p1", 1)), other);
    expect(heading()).toBe(counted(2));
    await decide("p1");
    await hear("dm", [channel("p2", 2), made("p1", 1)], other);
    expect(heading()).toBe(counted(1));
    expect(store.inboxCount(store.getState())).toBe(1);
    await decide("p2", "refused");
    await hear("dm", [refused("p2", 2), made("p1", 1)]);
    expect(cards()).toStrictEqual(["p1", "p2"]);
    expect(heading()).toBe(L("ui.pages.approvals"));
    expect(store.inboxCount(store.getState())).toBe(0);
    // Nothing comes in above them while they are read.
    expect(text()).not.toContain(nothingWaits());
    await click(closing()[0]);
    await click(closing()[0]);
    expect(cards()).toStrictEqual([]);
    expect(text()).toContain(nothingWaits());
  });

  it("keeps each in its place, the same card, with the keyboard on the last one decided", async () => {
    const [first, second, third] = [
      listed(channel("p1", 1)),
      listed(channel("p2", 2), "room"),
      listed(channel("p3", 3)),
    ];
    await opened(first, second, third);
    const before = card("p2");
    await decide("p2");
    expect(focusing).not.toHaveBeenCalled();
    await hear("room", [made("p2", 2)], first, third);
    expect(cards()).toStrictEqual(["p1", "p2", "p3"]);
    expect(card("p2")).toBe(before);
    expect(focusing.mock.contexts).toStrictEqual([
      before?.querySelector(".approval__title"),
    ]);
    // Heard again, it is left where it stands.
    await hear("room", [made("p2", 2)], first, third);
    expect(focusing).toHaveBeenCalledOnce();
  });

  it("stays the same card when the list comes without it before the news of its end", async () => {
    await opened(listed(channel("p1", 1)));
    const before = card("p1");
    await decide("p1");
    waiting = inboxOf();
    await news({ type: "inbox" });
    expect(card("p1")).toBe(before);
    await hear("dm", [made("p1", 1)]);
    expect(card("p1")).toBe(before);
    expect(outcome("p1")).toBe(doneWithLink("p1"));
    expect(replies.mock.calls).toStrictEqual([[{ conversationId: "dm" }]]);
  });

  it("tells all they decide in a row, also one proposed after another ended", async () => {
    const [first, second] = [
      listed(channel("p1", 1)),
      listed(channel("p2", 2)),
    ];
    await opened(first, second);
    await decide("p1");
    await decide("p2", "refused");
    await hear("dm", [refused("p2", 2), made("p1", 1)]);
    expect(cards()).toStrictEqual(["p1", "p2"]);
    const later = channel("p3", 3);
    await hear("dm", [later, refused("p2", 2), made("p1", 1)], listed(later));
    await decide("p3");
    await hear("dm", [made("p3", 3), refused("p2", 2), made("p1", 1)]);
    expect(cards()).toStrictEqual(["p1", "p2", "p3"]);
    expect(closing()).toHaveLength(3);
  });

  it("says nothing of one decided on another device, or out of time", async () => {
    const other = listed(channel("p3", 3));
    await opened(listed(channel("p1", 1)), listed(channel("p2", 2)), other);
    const late = channel("p2", 2, { state: "expired", status: "expired" });
    await hear("dm", [channel("p3", 3), late, made("p1", 1)], other);
    expect(cards()).toStrictEqual(["p3"]);
  });

  it("says how it ended when the answer to their decision was lost", async () => {
    await opened(listed(channel("p1", 1)));
    decided.mockRejectedValueOnce(new Error("Lost"));
    await decide("p1");
    expect(card("p1")?.querySelector(".approval__unconfirmed")).not.toBeNull();
    await hear("dm", [made("p1", 1)]);
    expect(outcome("p1")).toBe(doneWithLink("p1"));
  });
});

describe("what they may no longer read", () => {
  it.each([
    ["the conversation", { id: "dm", type: "conversation_removed" }],
    ["the agent", { id: "desk", type: "agent_removed" }],
  ] as const)("goes with %s, words and all", async (_what, lost) => {
    await opened(listed(channel("p1", 1)));
    await decide("p1");
    await hear("dm", [made("p1", 1)]);
    expect(text()).toContain("room-of-p1");
    // Were a late answer to bring it, it would still not be theirs.
    await news(lost);
    expect(cards()).toStrictEqual([]);
    expect(text()).not.toContain("room-of-p1");
    expect(text()).toContain(nothingWaits());
  });

  it("goes with the message that asked for it", async () => {
    await opened(listed(channel("p1", 1)));
    await decide("p1");
    await hear("dm", [made("p1", 1)]);
    await hear("dm", []);
    expect(cards()).toStrictEqual([]);
    expect(text()).not.toContain("room-of-p1");
  });
});

describe("leaving the page", () => {
  it("has only what waits when they come back", async () => {
    const other = listed(channel("p2", 2));
    await opened(listed(channel("p1", 1)), other);
    await decide("p1");
    await hear("dm", [channel("p2", 2), made("p1", 1)], other);
    expect(cards()).toStrictEqual(["p1", "p2"]);
    await go(null);
    await go(<InboxPage />);
    expect(cards()).toStrictEqual(["p2"]);
  });

  it("finds the same in the conversation: what they decided here is told there, and what they closed here is closed", async () => {
    const newest = listed(channel("n3", 3));
    await opened(listed(channel("n1", 1)), listed(channel("n2", 2)), newest);
    await decide("n1");
    await decide("n2");
    const said = [channel("n3", 3), made("n2", 2), made("n1", 1)];
    await hear("dm", said, newest);
    await click(closing()[0]);
    await go(<AgentReplyStatus conversationId="dm" />);
    expect(cards()).toStrictEqual(["n2", "n3"]);
  });
});
