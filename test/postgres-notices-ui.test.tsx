// What there is to read "For you" (docs/postgres-notices.md): the real page, thread panel, sidebar and store, with the
// server replaced at the RPC boundary.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import { INBOX_NOTICES } from "../src/shared/inbox-notices";
import { L } from "../src/shared/lang";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type {
  Agent,
  Conversation,
  Inbox,
  InboxNotice,
  Message,
} from "../src/shared/types";

const noop = (): void => {};
const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(document, { oninput: null });
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } });
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  Node: window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  ResizeObserver: class {
    observe = noop;
    unobserve = noop;
    disconnect = noop;
  },
  matchMedia: () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }),
  requestAnimationFrame: (paint: (at: number) => void) =>
    setTimeout(paint, 0, 0),
  cancelAnimationFrame: clearTimeout,
});

const called: InboxNotice = {
  id: "m-call",
  conversationId: "room",
  author: { kind: "person", id: "noa" },
  why: "mention",
  text: "@Alex, can you look?",
  at: 3,
};
const answered: InboxNotice = {
  id: "m-answer",
  conversationId: "room",
  threadId: "m-root",
  author: { kind: "agent", id: "desk" },
  why: "reply",
  text: "Done, it is in the folder.",
  at: 2,
};
const first: Message = {
  id: "m-root",
  conversationId: "room",
  author: { kind: "person", id: "me" },
  at: 1,
  text: "Where is it?",
};
const empty: Inbox = { approvals: [], questions: [] };
const question: Inbox["questions"][number] = {
  id: "ask",
  agentId: "desk",
  text: "Which one goes first?",
  askedTo: "me",
  requestedBy: "me",
  createdAt: 1,
  deadlineAt: Number.MAX_SAFE_INTEGER,
  state: "open",
};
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
const methods: Method[] = ["inbox", "readNotices", "markRead"];

let emit: (e: CoreEvent) => void = noop;
let snapshot: Result<"snapshot">;
const read = vi.fn<(asked: Params<"readNotices">) => Promise<void>>();
const inbox = vi.fn<() => Promise<Inbox>>();
type Answers = {
  [M in Method]?: (params: Params<M>) => Promise<Result<M>>;
};
const answers: Answers = {
  inbox,
  readNotices: async (asked) => {
    await read(asked);
  },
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
  disconnect() {},
}));
const { createRoot } = await import("react-dom/client");
const { InboxPage } = await import("../src/renderer/src/components/Pages");
const { ConversationView } =
  await import("../src/renderer/src/components/Conversation");
const { Rail } = await import("../src/renderer/src/components/Rail");
const store = await import("../src/renderer/src/store");

let root: Root;
beforeEach(() => {
  read.mockReset().mockResolvedValue(undefined);
  inbox.mockReset().mockResolvedValue(empty);
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
});

async function show(
  notices: InboxNotice[],
  {
    page = <InboxPage />,
    served = methods,
    waiting = empty,
  }: { page?: React.ReactNode; served?: Method[]; waiting?: Inbox } = {}
) {
  snapshot = {
    ...postgresSnapshot(
      {
        agents: [desk],
        boardReplies: [],
        conversations: [
          { id: "room", kind: "channel", members: [], name: "planning" },
          {
            id: "desk-dm",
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
        people: [
          { about: "", id: "me", name: "Alex", role: "member" },
          { about: "", id: "noa", name: "Noa", role: "member" },
        ],
        you: "me",
      },
      {
        installation: "Team",
        methods: served,
        name: "Alex",
        prefs: { language: "en" },
      }
    ),
    inbox: { ...waiting, ...(notices.length ? { notices } : {}) },
  };
  await act(async () => {
    await store.start();
  });
  await act(async () => {
    store.openPanel(null);
    store.navigate({ kind: "approvals" });
    root.render(page);
  });
}
const text = () => document.body.textContent ?? "";
const rows = () => [...document.querySelectorAll(".to-read")];
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (b) =>
      b.textContent?.trim() === label || b.getAttribute("aria-label") === label
  );
const click = async (el: HTMLElement | null | undefined) => {
  await act(async () => {
    el!.click();
  });
};
const news = async (e: CoreEvent) => {
  await act(async () => {
    emit(e);
  });
};
const tile = () =>
  button(L("ui.pages.forYou")) ??
  [...document.querySelectorAll(".rail button")].find((b) =>
    b.textContent?.includes(L("ui.pages.forYou"))
  );
const said = (n: InboxNotice, name: string) =>
  L(n.why === "mention" ? "ui.notices.mentioned" : "ui.notices.replied", {
    name,
    channel: "planning",
  });

describe("the page", () => {
  it("lists what there is to read apart from what waits on a decision", async () => {
    await show([called, answered], {
      waiting: { ...empty, questions: [question] },
    });
    expect(
      rows().map((r) => r.querySelector(".to-read__text")?.textContent)
    ).toStrictEqual([called.text, answered.text]);
    expect(rows()[0]!.textContent).toContain(said(called, "Noa"));
    expect(rows()[1]!.textContent).toContain(said(answered, "Desk"));
    const list = document.querySelector('section[aria-labelledby="to-read"]')!;
    expect(list.textContent).toContain(L("ui.notices.toRead", { count: 2 }));
    expect(list.textContent).not.toContain(question.text);
    expect(text().indexOf(question.text)).toBeLessThan(
      text().indexOf(called.text)
    );
    expect(text()).not.toContain(
      L("ui.notices.newest", { count: INBOX_NOTICES })
    );
  });

  it("says a message brought only files, and that there are older ones when there are", async () => {
    const all = Array.from({ length: INBOX_NOTICES }, (_, i) => ({
      ...called,
      id: `m-${i}`,
      text: i ? "More" : "",
    }));
    await show(all);
    expect(rows()[0]!.textContent).toContain(L("ui.notices.onlyFiles"));
    const older = L("ui.notices.newest", { count: INBOX_NOTICES });
    expect(text()).not.toContain(older);
    expect(text()).not.toContain(L("ui.notices.nothingHere"));
    await news({
      type: "inbox",
      inbox: { ...empty, notices: all, moreNotices: true },
    });
    expect(text()).toContain(older);
  });

  it("marks one, then all the rest", async () => {
    await show([called, answered]);
    await click(button(L("ui.notices.markOne", { what: said(called, "Noa") })));
    expect(read.mock.calls).toStrictEqual([[{ ids: [called.id] }]]);
    expect(rows()).toHaveLength(1);
    await click(button(L("ui.notices.markAll")));
    expect(read.mock.calls.at(-1)).toStrictEqual([{ ids: [answered.id] }]);
    expect(rows()).toHaveLength(0);
    expect(text()).toContain(L("ui.notices.nothingHere"));
  });

  it("keeps the message and says so when it could not be marked", async () => {
    await show([called]);
    read.mockRejectedValueOnce(new Error("Offline"));
    await click(button(L("ui.notices.markAll")));
    expect(store.getState().toasts.at(-1)?.text).toBe(L("ui.notices.failed"));
    expect(rows()).toHaveLength(1);
    expect(
      button(L("ui.notices.markAll"))!.hasAttribute("disabled")
    ).toBeFalsy();
  });

  it("drops what was read on another device, and what is in a conversation the person lost", async () => {
    await show([called, answered]);
    inbox.mockResolvedValueOnce({ ...empty, notices: [answered] });
    await news({ type: "inbox" });
    expect(rows()).toHaveLength(1);
    // The server is still to answer without it.
    inbox.mockReturnValue(new Promise(() => {}));
    await news({ type: "conversation_removed", id: "room" });
    expect(rows()).toHaveLength(0);
    expect(text()).not.toContain(answered.text);
  });

  it("lets go of a channel set aside, and brings it back with the channel", async () => {
    await show([called]);
    const channel = store.getState().conversations.find((c) => c.id === "room");
    const back: Conversation = { ...channel!, archived: false };
    await news({ type: "conversation", conversation: back });
    expect(inbox).not.toHaveBeenCalled();
    await news({
      type: "conversation",
      conversation: { ...back, archived: true },
    });
    expect(rows()).toHaveLength(0);

    inbox.mockResolvedValue({ ...empty, notices: [called] });
    await news({ type: "conversation", conversation: back });
    expect(inbox).toHaveBeenCalledOnce();
    expect(rows()).toHaveLength(1);
    // Taken out and put in again: the server lists it only after.
    inbox.mockResolvedValueOnce(empty);
    await news({ type: "conversation_removed", id: "room" });
    expect(rows()).toHaveLength(0);
    await news({ type: "conversation", conversation: back });
    expect(rows()).toHaveLength(1);
  });

  it("lets go at once of a message that was deleted, whether or not the server answers", async () => {
    await show([called, answered]);
    inbox.mockReturnValue(new Promise(() => {}));
    await news({
      type: "message_changed",
      message: { ...first, id: called.id, text: "", deletedAt: 9 },
    });
    expect(rows()).toHaveLength(1);
    expect(text()).not.toContain(called.text);
    expect(text()).toContain(answered.text);
  });

  it("shows a message that was edited with its words as they are now", async () => {
    await show([called]);
    const now: InboxNotice = { ...called, text: "Never mind" };
    inbox.mockResolvedValueOnce({ ...empty, notices: [now] });
    await news({
      type: "message_changed",
      message: { ...first, id: called.id, text: now.text, editedAt: 9 },
    });
    expect(text()).toContain(now.text);
    expect(text()).not.toContain(called.text);
    // One that isn't listed asks for nothing.
    await news({
      type: "message_changed",
      message: { ...first, text: "Where was it?", editedAt: 10 },
    });
    expect(inbox).toHaveBeenCalledOnce();
  });

  it("never shows the old words of one edited while the list was on its way", async () => {
    await show([]);
    let late: (old: Inbox) => void = noop;
    inbox.mockReturnValueOnce(
      new Promise((resolve) => {
        late = resolve;
      })
    );
    await news({ type: "inbox" });
    const now: InboxNotice = { ...called, text: "Never mind" };
    inbox.mockResolvedValueOnce({ ...empty, notices: [now] });
    await news({
      type: "message_changed",
      message: { ...first, id: called.id, text: now.text, editedAt: 9 },
    });
    await act(async () => {
      late({ ...empty, notices: [called] });
      await Promise.resolve();
    });
    expect(text()).toContain(now.text);
    expect(text()).not.toContain(called.text);
    // Both reads were answered: an edit of one that isn't listed asks for nothing.
    await news({
      type: "message_changed",
      message: { ...first, text: "Where was it?", editedAt: 10 },
    });
    expect(inbox).toHaveBeenCalledTimes(2);
  });

  it("speaks only of decisions to a server without it", async () => {
    await show([], { served: ["inbox"] });
    expect(text()).toContain(L("ui.pages.approvalsQuestionsDocuments"));
    expect(text()).toContain(L("ui.pages.whenAnAgentNeedsYourApproval"));
    expect(text()).not.toContain(L("ui.notices.nothingHere"));
  });
});

describe("opening one", () => {
  it("goes to the message of a channel", async () => {
    await show([called]);
    await click(document.querySelector<HTMLElement>(".to-read__open"));
    expect(store.getState().view).toMatchObject({
      kind: "conversation",
      id: "room",
      message: called.id,
    });
    expect(store.getState().panel).toBeNull();
  });

  it("goes to the answer in its thread, beside the message it started from", async () => {
    await show([answered]);
    await click(document.querySelector<HTMLElement>(".to-read__open"));
    expect(store.getState().view).toMatchObject({
      kind: "conversation",
      id: "room",
      message: "m-root",
    });
    expect(store.getState().panel).toMatchObject({
      kind: "thread",
      id: "m-root",
      focus: answered.id,
    });
  });

  it("reads what an open thread has, and what arrives there", async () => {
    await show([called, answered]);
    await act(async () => {
      store.navigate({ kind: "conversation", id: "room" });
      emit({ type: "message", message: first });
      store.openThread(first.id);
      root.render(<ConversationView id="room" />);
    });
    expect(read.mock.calls).toStrictEqual([[{ threadId: "m-root" }]]);
    inbox.mockResolvedValueOnce({
      ...empty,
      notices: [{ ...answered, id: "m-more", at: 5 }, called],
    });
    await news({ type: "inbox" });
    expect(read).toHaveBeenCalledTimes(2);
    expect(store.getState().inbox.notices).toStrictEqual([called]);
  });

  it("reads nothing of a thread that isn't on the screen yet", async () => {
    await show([answered]);
    await act(async () => {
      store.navigate({ kind: "conversation", id: "room" });
      store.openThread(first.id);
      root.render(<ConversationView id="room" />);
    });
    expect(read).not.toHaveBeenCalled();
    await news({ type: "message", message: first });
    expect(read).toHaveBeenCalledOnce();
  });

  it("reads what the page doesn't list of an open thread too", async () => {
    await show([called], { waiting: { ...empty, moreNotices: true } });
    await act(async () => {
      store.navigate({ kind: "conversation", id: "room" });
      emit({ type: "message", message: first });
      store.openThread(first.id);
      root.render(<ConversationView id="room" />);
    });
    expect(read.mock.calls).toStrictEqual([[{ threadId: "m-root" }]]);
  });
});

describe("the sidebar", () => {
  it("counts what waits on a decision, and marks what is only to read with a dot", async () => {
    await show([called], { page: <Rail /> });
    await act(async () => {
      store.navigate({ kind: "conversation", id: "desk-dm" });
    });
    const dot = tile()!.innerHTML;
    expect(dot).toContain("rail__new");
    await news({ type: "inbox", inbox: empty });
    expect(tile()!.innerHTML).not.toContain("rail__new");
    await news({
      type: "inbox",
      inbox: { ...empty, questions: [question], notices: [called] },
    });
    expect(tile()!.textContent).toContain("1");
    expect(tile()!.textContent).not.toContain("2");
  });
});
