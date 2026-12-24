// Reactions to a message (docs/postgres-message-reactions.md): the real conversation, thread and store, with the server
// replaced at the RPC boundary. Nothing changes on the page before the server says so.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import { L } from "../src/shared/lang";
import { REACTIONS } from "../src/shared/reactions";
import type { MessageReaction } from "../src/shared/reactions";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type { Agent, Conversation, Message } from "../src/shared/types";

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

const room: Conversation = {
  id: "room",
  kind: "channel",
  members: ["desk"],
  name: "planning",
};
const dm: Conversation = {
  id: "desk-dm",
  kind: "dm",
  members: ["desk"],
  name: "desk",
  owner: "me",
};
const mine: Message = {
  id: "m-mine",
  conversationId: "room",
  author: { kind: "person", id: "me" },
  at: 10,
  text: "The meeting is on Monday",
};
const theirs: Message = {
  ...mine,
  id: "m-theirs",
  author: { kind: "person", id: "noa" },
  at: 11,
  text: "Works for me",
};
const answer: Message = {
  ...mine,
  id: "m-answer",
  author: { kind: "agent", id: "desk" },
  at: 12,
  text: "I wrote it down.",
};
const line: Message = {
  ...mine,
  id: "m-line",
  author: { kind: "system" },
  at: 13,
  text: "Noa joined",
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
const methods: Method[] = [
  "inbox",
  "markRead",
  "olderMessages",
  "threadMessages",
  "react",
];
const liked: MessageReaction[] = [
  { emoji: "👍", people: ["noa", "me", "gone"] },
  { emoji: "👀", people: ["noa"] },
];

let emit: (e: CoreEvent) => void = noop;
let snapshot: Result<"snapshot">;
const react = vi.fn<(asked: Params<"react">) => Promise<void>>();
const older = vi.fn<() => Promise<Result<"olderMessages">>>();
const inThread = vi.fn<() => Promise<Message[]>>();
type Answers = {
  [M in Method]?: (params: Params<M>) => Promise<Result<M>>;
};
const answers: Answers = {
  inbox: async () => await Promise.resolve({ approvals: [], questions: [] }),
  markRead: async () => {
    await Promise.resolve();
  },
  olderMessages: older,
  react: async (asked) => {
    await react(asked);
  },
  snapshot: async () => await Promise.resolve(snapshot),
  threadMessages: inThread,
};
vi.mock(import("../src/renderer/src/rpc"), () => ({
  call: async <M extends Method>(
    method: M,
    ...[params]: Params<M> extends undefined ? [] : [Params<M>]
  ): Promise<Result<M>> => {
    const answer_: Answers[M] = answers[method];
    if (answer_ === undefined) {
      throw new Error(`Nothing answers ${method}`);
    }
    return await answer_(params!);
  },
  connect: async (apply: typeof emit) => {
    emit = apply;
    await Promise.resolve();
  },
  disconnect() {},
}));
const { createRoot } = await import("react-dom/client");
const { ConversationView } =
  await import("../src/renderer/src/components/Conversation");
const store = await import("../src/renderer/src/store");
// The buttons that took the keyboard, in order: the last one has it.
let focused: HTMLElement[] = [];
Object.defineProperty(document, "activeElement", {
  get: () => focused.at(-1) ?? null,
});
Object.assign(window.HTMLButtonElement.prototype, {
  focus(this: HTMLElement) {
    focused.push(this);
  },
});
const focusedNames = () => focused.map((b) => b.getAttribute("title"));
const escape = async () => {
  await act(async () => {
    window.dispatchEvent(
      Object.assign(new window.Event("keydown"), { key: "Escape" })
    );
  });
};

let root: Root;
beforeEach(() => {
  react.mockReset().mockResolvedValue(undefined);
  older.mockReset().mockResolvedValue({ messages: [], since: 0 });
  inThread.mockReset().mockResolvedValue([]);
  focused = [];
  root = createRoot(document.querySelector("#root")!);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
});

async function show(
  messages: Message[],
  {
    conversation = room,
    light = false,
    served = methods,
    since,
  }: {
    conversation?: Conversation;
    light?: boolean;
    served?: Method[];
    since?: number;
  } = {}
) {
  const opened = postgresSnapshot(
    {
      agents: [desk],
      boardReplies: [],
      conversations: [conversation],
      former: [{ id: "gone", name: "Rui" }],
      managesAgents: false,
      messages,
      pendingDms: [],
      people: [
        { about: "", id: "me", name: "Alex", role: "member" },
        { about: "", id: "noa", name: "Noa", role: "member" },
      ],
      ...(since === undefined ? {} : { since: { [conversation.id]: since } }),
      you: "me",
    },
    {
      installation: "Team",
      methods: served,
      name: "Alex",
      prefs: { language: "en" },
    }
  );
  snapshot = {
    ...opened,
    settings: { ...opened.settings, ...(light ? { viewMode: "leve" } : {}) },
  };
  await act(async () => {
    await store.start();
  });
  await act(async () => {
    store.openPanel(null);
    root.render(<ConversationView id={conversation.id} />);
  });
}
const row = (id: string) => document.querySelector(`[data-id="${id}"]`);
const chips = (id: string) => [
  ...(row(id)?.querySelectorAll<HTMLButtonElement>("button.reaction") ?? []),
];
// Each reaction the message shows: what it says, whose, and whether mine is among them.
const shown = (id: string) =>
  chips(id).map((b) => [
    b.textContent,
    b.getAttribute("title"),
    b.getAttribute("aria-pressed"),
  ]);
const opener = (id: string) =>
  row(id)?.querySelector<HTMLButtonElement>(".reaction-tools button") ??
  undefined;
const panel = () => document.querySelector(".reaction-pop");
const picks = () => [
  ...(panel()?.querySelectorAll<HTMLButtonElement>(".reaction-pick button") ??
    []),
];
const who = () =>
  [...(panel()?.querySelectorAll(".reaction-who li") ?? [])].map(
    (li) => li.textContent
  );
const click = async (el: HTMLElement | undefined) => {
  await act(async () => {
    el!.click();
  });
};
const news = async (reactions: MessageReaction[], messageId = mine.id) => {
  await act(async () => {
    emit({
      conversationId: room.id,
      messageId,
      reactions,
      type: "message_reactions",
    });
  });
};
const change = async (message: Message) => {
  await act(async () => {
    emit({ message, type: "message_changed" });
  });
};
const toast = () => store.getState().toasts.at(-1)?.text ?? "";

describe("what a message shows", () => {
  it("shows each reaction with how many put it there and who, me last and marked", async () => {
    await show([{ ...mine, reactions: liked }, theirs]);
    expect(shown(mine.id)).toStrictEqual([
      ["👍3", "Noa, Rui (no access), and you", "true"],
      ["👀1", "Noa", "false"],
    ]);
    expect(
      chips(mine.id).map((b) => b.getAttribute("aria-label"))
    ).toStrictEqual(["👍 3: Noa, Rui (no access), and you", "👀 1: Noa"]);
    expect(row(theirs.id)!.querySelector(".reactions")).toBeNull();
    // Who reacted opens for whoever has no pointer to rest on them.
    await click(opener(mine.id));
    expect(who()).toStrictEqual(["👍Noa, Rui (no access), and you", "👀Noa"]);
  });

  it("puts mine with a press on one that is there, and takes it back with another, once the server says so", async () => {
    await show([{ ...mine, reactions: liked }]);
    await click(chips(mine.id)[1]);
    await click(chips(mine.id)[0]);
    expect(react.mock.calls).toStrictEqual([
      [{ emoji: "👀", messageId: mine.id, on: true }],
      [{ emoji: "👍", messageId: mine.id, on: false }],
    ]);
    expect(shown(mine.id)).toHaveLength(2);
    expect(shown(mine.id)[0]).toStrictEqual([
      "👍3",
      "Noa, Rui (no access), and you",
      "true",
    ]);
    await news([{ emoji: "👀", people: ["noa", "me"] }]);
    expect(shown(mine.id)).toStrictEqual([["👀2", "Noa and you", "true"]]);
    await news([]);
    expect(row(mine.id)!.querySelector(".reactions")).toBeNull();
    expect(row(mine.id)!.textContent).toContain(mine.text);
  });

  it("moves the keyboard on from the one that goes with mine, and from no other", async () => {
    await show([
      { ...mine, reactions: [...liked, { emoji: "🎉", people: ["me"] }] },
    ]);
    await click(chips(mine.id)[0]);
    await click(chips(mine.id)[1]);
    expect(focused).toStrictEqual([]);
    await click(chips(mine.id)[2]);
    expect(focusedNames()).toStrictEqual([L("ui.reactions.react")]);
  });

  it("says why when it could not be changed, and keeps what was there", async () => {
    react.mockRejectedValue(new Error("Not today"));
    await show([{ ...mine, reactions: liked }]);
    await click(chips(mine.id)[1]);
    expect(toast()).toBe(`${L("ui.store.iCouldntSaveTheReaction")} Not today`);
    expect(shown(mine.id)).toHaveLength(2);
  });
});

describe("putting one", () => {
  it("opens the list on people's and agents' messages, and puts the one pressed", async () => {
    await show([mine, theirs, answer, line]);
    expect(opener(line.id)).toBeUndefined();
    for (const { id } of [mine, theirs, answer]) {
      expect(opener(id)?.getAttribute("title")).toBe(L("ui.reactions.react"));
    }
    await click(opener(answer.id));
    expect(picks().map((b) => b.textContent)).toStrictEqual([...REACTIONS]);
    expect(who()).toStrictEqual([]);
    await click(picks()[3]);
    expect(react.mock.calls).toStrictEqual([
      [{ emoji: "🎉", messageId: answer.id, on: true }],
    ]);
    // Closed, with the keyboard back where it was.
    expect(panel()).toBeNull();
    expect(focusedNames()).toStrictEqual([L("ui.reactions.react")]);
  });

  it("closes on Escape, with the keyboard back where it was", async () => {
    await show([mine]);
    await click(opener(mine.id));
    picks()[2]!.focus();
    await escape();
    expect(panel()).toBeNull();
    expect(focusedNames()).toStrictEqual([null, L("ui.reactions.react")]);
    // Elsewhere on the page, the keyboard stays there.
    await click(opener(mine.id));
    focused = [];
    await escape();
    expect(panel()).toBeNull();
    expect(focused).toStrictEqual([]);
  });

  it("marks mine in the list, and takes it back there", async () => {
    await show([{ ...mine, reactions: liked }]);
    await click(opener(mine.id));
    expect(
      picks()
        .filter((b) => b.getAttribute("aria-pressed") === "true")
        .map((b) => b.textContent)
    ).toStrictEqual(["👍"]);
    await click(picks()[0]);
    expect(react.mock.calls).toStrictEqual([
      [{ emoji: "👍", messageId: mine.id, on: false }],
    ]);
  });

  it("is not offered in a private conversation, nor where the server has no such thing", async () => {
    await show([{ ...mine, conversationId: dm.id }], { conversation: dm });
    expect(row(mine.id)!.textContent).toContain(mine.text);
    expect(opener(mine.id)).toBeUndefined();
    await show([mine], { served: ["inbox", "markRead"] });
    expect(row(mine.id)!.textContent).toContain(mine.text);
    expect(opener(mine.id)).toBeUndefined();
  });

  it("only takes mine back in a channel set aside, and still says who reacted", async () => {
    await show([{ ...mine, reactions: liked }, theirs], {
      conversation: { ...room, archived: true },
    });
    expect(chips(mine.id).map((b) => b.disabled)).toStrictEqual([false, true]);
    await click(chips(mine.id)[0]);
    expect(react.mock.calls).toStrictEqual([
      [{ emoji: "👍", messageId: mine.id, on: false }],
    ]);
    expect(opener(theirs.id)).toBeUndefined();
    expect(opener(mine.id)?.getAttribute("title")).toBe(L("ui.reactions.who"));
    await click(opener(mine.id));
    expect(picks()).toStrictEqual([]);
    expect(who()).toHaveLength(2);
  });

  it("does the same in the light view, on both sides", async () => {
    await show([{ ...mine, reactions: liked }, theirs, answer], {
      light: true,
    });
    expect(document.querySelector(".lvm--me")).not.toBeNull();
    expect(shown(mine.id)).toHaveLength(2);
    for (const { id } of [mine, theirs, answer]) {
      expect(opener(id)).toBeDefined();
    }
    await click(opener(theirs.id));
    await click(picks()[1]);
    expect(react.mock.calls).toStrictEqual([
      [{ emoji: "✅", messageId: theirs.id, on: true }],
    ]);
  });
});

describe("a message its author changed", () => {
  it.each([false, true])(
    "keeps them on an edit, and shows none of a deleted one, nor a way to put one (light view: %s)",
    async (light) => {
      await show([{ ...theirs, reactions: liked }], { light });
      await change({
        ...theirs,
        editedAt: 20,
        reactions: liked,
        text: "On Tuesday",
      });
      expect(shown(theirs.id)).toHaveLength(2);
      await change({ ...theirs, deletedAt: 21, text: "" });
      expect(row(theirs.id)!.textContent).toContain(L("ui.ownMessage.deleted"));
      expect(shown(theirs.id)).toStrictEqual([]);
      expect(opener(theirs.id)).toBeUndefined();
    }
  );

  it("doesn't put back the ones it had on a page of the history from before", async () => {
    let arrive: (page: Result<"olderMessages">) => void = noop;
    older.mockReturnValue(
      // oxlint-disable-next-line promise/avoid-new -- the page arrives when the test says so
      new Promise((resolve) => {
        arrive = resolve;
      })
    );
    await show([theirs], { since: theirs.at });
    await news(liked);
    await change({ ...mine, deletedAt: 21, text: "" });
    await act(async () => {
      arrive({ messages: [{ ...mine, reactions: liked }], since: 0 });
    });
    expect(row(mine.id)!.textContent).toContain(L("ui.ownMessage.deleted"));
    expect(shown(mine.id)).toStrictEqual([]);
  });
});

describe("what was on its way", () => {
  it("shows a page of the history with the reactions as they are now", async () => {
    let arrive: (page: Result<"olderMessages">) => void = noop;
    older.mockReturnValue(
      // oxlint-disable-next-line promise/avoid-new -- the page arrives when the test says so
      new Promise((resolve) => {
        arrive = resolve;
      })
    );
    await show([theirs], { since: theirs.at });
    await news([{ emoji: "🎉", people: ["me"] }]);
    await act(async () => {
      arrive({ messages: [{ ...mine, reactions: liked }], since: 0 });
    });
    expect(shown(mine.id)).toStrictEqual([["🎉1", "you", "true"]]);
  });

  it("does the same with a thread, and believes one read after the change", async () => {
    let arrive: (list: Message[]) => void = noop;
    inThread.mockReturnValue(
      // oxlint-disable-next-line promise/avoid-new -- the thread arrives when the test says so
      new Promise((resolve) => {
        arrive = resolve;
      })
    );
    await show([theirs]);
    let done: Promise<void> | undefined;
    await act(async () => {
      done = store.loadThread(mine.id);
    });
    await news([]);
    await act(async () => {
      arrive([{ ...mine, reactions: liked }]);
      await done;
    });
    expect(row(mine.id)!.textContent).toContain(mine.text);
    expect(shown(mine.id)).toStrictEqual([]);

    await news([], answer.id);
    inThread.mockResolvedValue([{ ...answer, reactions: liked }]);
    await act(async () => {
      await store.loadThread(answer.id);
    });
    expect(shown(answer.id)).toHaveLength(2);
  });

  it("believes the page opened again, and says nothing of a message it doesn't have", async () => {
    await show([mine]);
    await news([{ emoji: "🎉", people: ["me"] }]);
    await news(liked, "elsewhere");
    expect(shown(mine.id)).toHaveLength(1);
    await show([{ ...mine, reactions: liked }]);
    expect(shown(mine.id)).toHaveLength(2);
    expect(row("elsewhere")).toBeNull();
  });
});
