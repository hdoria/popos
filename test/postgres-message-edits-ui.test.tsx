// Changing and deleting a message of one's own (docs/postgres-message-edits.md): the real conversation, thread panel and
// store, with the server replaced at the RPC boundary. Nothing changes on the page before the server says so.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import { L } from "../src/shared/lang";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type {
  Agent,
  Artifact,
  Conversation,
  Inbox,
  Message,
  MessageHit,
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
const photo: Artifact = {
  agentId: "",
  conversationId: "room",
  createdAt: 10,
  id: "photo",
  kind: "image",
  messageId: mine.id,
  name: "board.png",
  size: 10,
  source: "",
  title: "board.png",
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
const empty: Inbox = { approvals: [], questions: [] };
const methods: Method[] = [
  "inbox",
  "markRead",
  "olderMessages",
  "threadMessages",
  "editMessage",
  "deleteMessage",
  "searchMessages",
];

let emit: (e: CoreEvent) => void = noop;
let snapshot: Result<"snapshot">;
const edit = vi.fn<(asked: Params<"editMessage">) => Promise<void>>();
const erase = vi.fn<(asked: Params<"deleteMessage">) => Promise<void>>();
const inbox = vi.fn<() => Promise<Inbox>>();
const older = vi.fn<() => Promise<Result<"olderMessages">>>();
const inThread = vi.fn<() => Promise<Message[]>>();
const search = vi.fn<() => Promise<MessageHit[]>>();
type Answers = {
  [M in Method]?: (params: Params<M>) => Promise<Result<M>>;
};
const answers: Answers = {
  deleteMessage: async (asked) => {
    await erase(asked);
  },
  editMessage: async (asked) => {
    await edit(asked);
  },
  inbox,
  markRead: async () => {
    await Promise.resolve();
  },
  olderMessages: older,
  searchMessages: search,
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
const { useFoundHits } = await import("../src/renderer/src/components/Dialogs");
const { forgetEdit } = await import("../src/renderer/src/own-messages");
const store = await import("../src/renderer/src/store");
// The fields that took the keyboard, by their names.
let focused: (string | null)[] = [];
Object.assign(window.HTMLTextAreaElement.prototype, {
  focus(this: HTMLElement) {
    focused.push(this.getAttribute("aria-label"));
  },
});

// What a search of the messages has found so far.
function Found({ scope }: { scope?: string }) {
  const { hits } = useFoundHits("monday", scope);
  return <p id="found">{hits.map((hit) => hit.label).join(", ")}</p>;
}

let root: Root;
beforeEach(() => {
  edit.mockReset().mockResolvedValue(undefined);
  erase.mockReset().mockResolvedValue(undefined);
  inbox.mockReset().mockResolvedValue(empty);
  older.mockReset().mockResolvedValue({ messages: [], since: 0 });
  inThread.mockReset().mockResolvedValue([]);
  search.mockReset().mockResolvedValue([]);
  focused = [];
  forgetEdit(mine.id);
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
      former: [],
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
const within = (scope: Element | null, label: string) =>
  [...(scope?.querySelectorAll("button") ?? [])].find(
    (b) =>
      b.textContent?.trim() === label || b.getAttribute("aria-label") === label
  );
const editButton = (id = mine.id) => within(row(id), L("ui.ownMessage.edit"));
const deleteButton = (id = mine.id) =>
  within(row(id), L("ui.ownMessage.delete"));
const field = () =>
  document.querySelector<HTMLTextAreaElement>(".msg__edit textarea");
// linkedom keeps the words a field opens with apart from the ones typed in it.
const openedWith = () => field()!.defaultValue;
const save = () =>
  within(document.querySelector(".msg__edit"), L("ui.ownMessage.save"));
const dialog = () => document.querySelector(".modal");
const confirm = () => within(dialog(), L("ui.ownMessage.deleteConfirm"));
const click = async (el: HTMLElement | null | undefined) => {
  await act(async () => {
    el!.click();
  });
};
const type = async (text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value"
    )!.set!.call(field(), text);
    field()!.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
};
const press = async (key: string, more: Record<string, unknown> = {}) => {
  const e = new window.Event("keydown", { bubbles: true, cancelable: true });
  Object.assign(e, { key, ...more });
  await act(async () => {
    field()!.dispatchEvent(e);
  });
};
const news = async (e: CoreEvent) => {
  await act(async () => {
    emit(e);
  });
};
const reactButton = () => row(mine.id)!.querySelector(".reaction-tools button");
// Noa reacts to my message.
const reacted = async () => {
  await news({
    conversationId: room.id,
    messageId: mine.id,
    reactions: [{ emoji: "🎉", people: ["noa"] }],
    type: "message_reactions",
  });
};
const changed = async (message: Partial<Message>) => {
  await news({ type: "message_changed", message: { ...mine, ...message } });
};
// What it asks before deleting my message in this conversation.
const askedIn = async (conversation: Conversation, aside = false) => {
  const message = { ...mine, conversationId: conversation.id };
  const opening = { ...message, id: "m-opening" };
  await show(
    aside ? [opening, { ...message, threadId: opening.id }] : [message],
    { conversation }
  );
  if (aside) {
    await act(async () => {
      store.openPanel({ id: opening.id, kind: "thread" });
    });
  }
  await click(deleteButton());
  const asked = dialog()!.textContent;
  await click(within(dialog(), L("ui.conversation.cancel")));
  return asked;
};
// My message as it shows when it changed while the page that brings it was on its way.
const changedOnTheWay = async (
  read: () => Promise<void>,
  arrive: () => void
) => {
  let done: Promise<void> | undefined;
  await act(async () => {
    done = read();
  });
  await changed({ editedAt: 20, text: "On Tuesday" });
  await act(async () => {
    arrive();
    await done;
  });
  return row(mine.id)!.textContent;
};
// The message's row goes from the page, as with the scroll, and comes back.
const back = async () => {
  await act(async () => {
    root.render(<p />);
  });
  expect(row(mine.id)).toBeNull();
  await act(async () => {
    root.render(<ConversationView id={room.id} />);
  });
};
const lastReply = () =>
  document.querySelector(".lvt-replies-link__last")!.textContent;
const found = () => document.querySelector("#found")!.textContent;
const toast = () => store.getState().toasts.at(-1)?.text ?? "";

describe("who can", () => {
  it("offers both only on what the person wrote", async () => {
    await show([mine, theirs, answer]);
    expect(editButton()).toBeDefined();
    expect(deleteButton()).toBeDefined();
    for (const other of [theirs, answer]) {
      expect(row(other.id)!.textContent).toContain(other.text);
      expect(editButton(other.id)).toBeUndefined();
      expect(deleteButton(other.id)).toBeUndefined();
    }
  });

  it("offers neither where the server has no such thing", async () => {
    await show([mine], { served: ["inbox", "markRead"] });
    expect(row(mine.id)!.textContent).toContain(mine.text);
    expect(editButton()).toBeUndefined();
    expect(deleteButton()).toBeUndefined();
  });

  it("offers only deleting in a channel set aside", async () => {
    await show([mine], { conversation: { ...room, archived: true } });
    expect(editButton()).toBeUndefined();
    expect(deleteButton()).toBeDefined();
  });

  it("offers both in the light view too", async () => {
    await show([mine], { light: true });
    expect(document.querySelector(".lvm--me")).not.toBeNull();
    await click(editButton());
    expect(openedWith()).toBe(mine.text);
    await press("Escape");
    expect(row(mine.id)!.textContent).toContain(mine.text);
    await changed({ deletedAt: 20, text: "" });
    expect(row(mine.id)!.textContent).toContain(L("ui.ownMessage.deleted"));
    expect(deleteButton()).toBeUndefined();
  });
});

describe("what was said in a call", () => {
  it.each([false, true])(
    "is marked beside what was typed (light view: %s)",
    async (light) => {
      // The last two are lines of the agent in a row, which the view groups.
      const said = [mine, answer, { ...answer, at: 13, id: "m-next" }].map(
        (message) => ({
          ...message,
          id: `${message.id}-said`,
          spoken: true as const,
        })
      );
      await show([mine, answer, ...said], { light });
      const marked = [...document.querySelectorAll(".msg__spoken")].map(
        (mark) => mark.closest<HTMLElement>("[data-id]")?.dataset.id
      );
      expect(marked).toStrictEqual(said.map(({ id }) => id));
      expect(
        document.querySelector('[data-id="m-next-said"]')?.className
      ).toContain("--grouped");
      // The head of a message of mine is never shown.
      expect(
        document.querySelector(".msg--me .msg__head .msg__spoken")
      ).toBeNull();
    }
  );
});

describe("changing", () => {
  it("saves with Enter what was typed, and shows it once the server says so", async () => {
    await show([mine]);
    await click(editButton());
    expect(openedWith()).toBe(mine.text);
    expect(editButton()).toBeUndefined();
    await type("  The meeting is on Tuesday \n");
    await press("Enter");
    expect(edit.mock.calls).toStrictEqual([
      [{ messageId: mine.id, text: "The meeting is on Tuesday" }],
    ]);
    expect(field()).toBeNull();
    expect(row(mine.id)!.textContent).toContain(mine.text);
    expect(row(mine.id)!.querySelector(".msg__edited")).toBeNull();
    await changed({ editedAt: 20, text: "The meeting is on Tuesday" });
    expect(row(mine.id)!.textContent).toContain("Tuesday");
    expect(row(mine.id)!.textContent).not.toContain("Monday");
    expect(row(mine.id)!.querySelector(".msg__edited")!.textContent).toBe(
      L("ui.ownMessage.edited")
    );
  });

  it("goes to a new line with Shift+Enter, and leaves alone an Enter that ends a composition", async () => {
    await show([mine]);
    await click(editButton());
    await type("Another");
    await press("Enter", { shiftKey: true });
    await press("Enter", { isComposing: true });
    expect(edit).not.toHaveBeenCalled();
    expect(field()!.value).toBe("Another");
  });

  it("leaves the words as they were with Esc, Cancel, or when nothing changed", async () => {
    await show([mine]);
    await click(editButton());
    await type("Never sent");
    await press("Escape");
    expect(field()).toBeNull();
    await click(editButton());
    expect(openedWith()).toBe(mine.text);
    await type("Never sent");
    await click(
      within(document.querySelector(".msg__edit"), L("ui.conversation.cancel"))
    );
    expect(field()).toBeNull();
    await click(editButton());
    await type(`${mine.text}  `);
    await press("Enter");
    expect(field()).toBeNull();
    expect(edit).not.toHaveBeenCalled();
    expect(row(mine.id)!.textContent).toContain(mine.text);
  });

  it("can't save no words at all, unless the message has files", async () => {
    await show([mine]);
    await click(editButton());
    await type("  ");
    expect(save()!.hasAttribute("disabled")).toBeTruthy();
    await press("Enter");
    expect(edit).not.toHaveBeenCalled();
    await press("Escape");
    await show([{ ...mine, attachments: [photo] }]);
    await click(editButton());
    await type("  ");
    expect(save()!.hasAttribute("disabled")).toBeFalsy();
    await press("Enter");
    expect(edit.mock.calls).toStrictEqual([[{ messageId: mine.id, text: "" }]]);
  });

  it("keeps what was typed and says why when it could not be saved", async () => {
    await show([mine]);
    edit.mockRejectedValueOnce(new Error("The channel was set aside."));
    await click(editButton());
    await type("On Tuesday");
    await press("Enter");
    expect(toast()).toContain(L("ui.store.iCouldntEditTheMessage"));
    expect(toast()).toContain("The channel was set aside.");
    expect(field()!.value).toBe("On Tuesday");
    expect(save()!.hasAttribute("disabled")).toBeFalsy();
    await press("Enter");
    expect(edit).toHaveBeenCalledTimes(2);
    expect(field()).toBeNull();
  });

  it("sends once while the server is still to answer", async () => {
    await show([mine]);
    edit.mockReturnValueOnce(new Promise(noop));
    await click(editButton());
    await type("On Tuesday");
    await press("Enter");
    await press("Enter");
    expect(edit).toHaveBeenCalledOnce();
    expect(save()!.hasAttribute("disabled")).toBeTruthy();
  });
});

describe("what is being typed", () => {
  it("is still there when the message comes back to the page, and takes nobody from where they are", async () => {
    await show([mine]);
    await click(editButton());
    expect(focused).toContain(L("ui.ownMessage.field"));
    focused = [];
    await type("On Tuesday, perhaps");
    await back();
    expect(openedWith()).toBe("On Tuesday, perhaps");
    expect(focused).not.toContain(L("ui.ownMessage.field"));
    await press("Enter");
    expect(edit.mock.calls).toStrictEqual([
      [{ messageId: mine.id, text: "On Tuesday, perhaps" }],
    ]);
    await back();
    expect(field()).toBeNull();
  });

  it("is gone once it was left", async () => {
    await show([mine]);
    await click(editButton());
    await type("Never sent");
    await press("Escape");
    await back();
    expect(field()).toBeNull();
    await click(editButton());
    expect(openedWith()).toBe(mine.text);
  });
});

describe("deleting", () => {
  it("asks before, and only goes on with a yes", async () => {
    await show([mine]);
    await click(deleteButton());
    expect(dialog()!.textContent).toContain(L("ui.ownMessage.deleteBody"));
    expect(dialog()!.textContent).not.toContain(
      L("ui.ownMessage.deleteSummaryToo")
    );
    await click(within(dialog(), L("ui.conversation.cancel")));
    expect(dialog()).toBeNull();
    expect(erase).not.toHaveBeenCalled();
    await click(deleteButton());
    await click(confirm());
    expect(erase.mock.calls).toStrictEqual([[{ messageId: mine.id }]]);
    expect(dialog()).toBeNull();
    expect(row(mine.id)!.textContent).toContain(mine.text);
  });

  it("keeps the message and says why when it could not be deleted", async () => {
    await show([mine]);
    erase.mockRejectedValueOnce(new Error("Offline"));
    await click(deleteButton());
    await click(confirm());
    expect(toast()).toContain(L("ui.store.iCouldntDeleteTheMessage"));
    expect(toast()).toContain("Offline");
    expect(row(mine.id)!.textContent).toContain(mine.text);
    expect(deleteButton()).toBeDefined();
  });

  it("takes the words and files off the page, keeps what was answered, and reads again what waits on a decision", async () => {
    const reply = { ...theirs, threadId: mine.id };
    await show([{ ...mine, attachments: [photo] }, reply]);
    expect(store.getState().artifacts).toHaveLength(1);
    await click(editButton());
    const before = inbox.mock.calls.length;
    await changed({ deletedAt: 20, text: "" });
    const left = row(mine.id)!;
    expect(left.textContent).toContain(L("ui.ownMessage.deleted"));
    expect(left.textContent).not.toContain(mine.text);
    expect(left.querySelector("img")).toBeNull();
    expect(field()).toBeNull();
    expect(editButton()).toBeUndefined();
    expect(deleteButton()).toBeUndefined();
    expect(store.getState().artifacts).toStrictEqual([]);
    expect(inbox.mock.calls.length).toBeGreaterThan(before);
    await act(async () => {
      store.openThread(mine.id);
    });
    expect(row(theirs.id)!.textContent).toContain(theirs.text);
  });

  it("closes its picture, large or at the side, and leaves another's open, as an edit does its own", async () => {
    const other = { ...photo, id: "photo-2", messageId: theirs.id };
    const messages = [
      { ...mine, attachments: [photo] },
      { ...theirs, attachments: [other] },
    ];
    const deleted = { deletedAt: 20, text: "" };
    const open = async (file: Artifact, change: Partial<Message>) => {
      await show(messages);
      await act(async () => {
        store.openLightbox(
          [{ artifact: file, title: file.title, url: file.id }],
          0
        );
        store.openPanel({ kind: "artifact", id: file.id });
      });
      await changed(change);
      const { lightbox, panel } = store.getState();
      return [lightbox !== null, panel !== null];
    };
    await expect(open(photo, deleted)).resolves.toStrictEqual([false, false]);
    await expect(open(other, deleted)).resolves.toStrictEqual([true, true]);
    const edited = { attachments: [photo], editedAt: 20, text: "On Tuesday" };
    await expect(open(photo, edited)).resolves.toStrictEqual([true, true]);
  });

  it("is said where its first words were, under what it answered", async () => {
    const reply = { ...mine, threadId: theirs.id };
    await show([theirs, reply], {
      conversation: { ...room, threads: true },
      light: true,
    });
    expect(lastReply()).toContain(mine.text);
    await changed({ deletedAt: 20, text: "", threadId: theirs.id });
    expect(lastReply()).toContain(L("ui.ownMessage.deleted"));
  });

  it.each([
    { kind: "person", light: true },
    { kind: "person", light: false },
    { kind: "routine", light: false },
  ] as const)(
    "is not a new reply under the message it answered (from a $kind, light view: $light)",
    async ({ kind, light }) => {
      const dot = () =>
        document.querySelector(
          light ? ".lvt-replies-link .lv-dot" : ".thread-link__dot"
        );
      const opening = {
        ...mine,
        author: { id: "me", kind },
        id: "m-opening",
      };
      const reply = { ...theirs, id: "m-reply", threadId: opening.id };
      await show([opening, reply], {
        conversation: { ...room, threads: true },
        light,
      });
      expect(dot()).not.toBeNull();
      await changed({ ...reply, deletedAt: 20, text: "" });
      expect(dot()).toBeNull();
    }
  );

  it("says when a private conversation's summary goes too", async () => {
    const tooLate = L("ui.ownMessage.deleteSummaryToo");
    const summary = { ...dm, summary: "We meet on Monday", summaryAt: 30 };
    await expect(askedIn(summary)).resolves.toContain(tooLate);
    await expect(askedIn({ ...summary, summaryAt: 5 })).resolves.not.toContain(
      tooLate
    );
    await expect(askedIn({ ...summary, summary: "" })).resolves.not.toContain(
      tooLate
    );
    // The summary is of what isn't in a thread.
    await expect(askedIn(summary, true)).resolves.not.toContain(tooLate);
  });
});

describe("an open search", () => {
  it.each([undefined, room.id])(
    "asks again when a message changes, on the page or not (in %s)",
    async (scope) => {
      const hit: MessageHit = {
        at: mine.at,
        author: "Alex",
        conversationId: room.id,
        messageId: mine.id,
        snippet: mine.text,
        where: "planning",
      };
      await show([theirs]);
      search.mockResolvedValueOnce([hit]);
      await act(async () => {
        root.render(scope === undefined ? <Found /> : <Found scope={scope} />);
      });
      await vi.waitFor(async () => {
        await act(async () => {
          await Promise.resolve();
        });
        expect(found()).toBe(mine.text);
      });
      await changed({ deletedAt: 20, text: "" });
      expect(found()).toBe("");
      await vi.waitFor(() => {
        expect(search).toHaveBeenCalledTimes(2);
      });
    }
  );
});

describe("its reactions", () => {
  const served: Method[] = [...methods, "react"];
  const reactions = [{ emoji: "👍", people: ["noa"] }];

  it("stay with new words, beside the ways to change it, and go with a deleted message", async () => {
    for (const light of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- one page is shared: its steps go in order
      await show([{ ...mine, reactions }], { light, served });
      // oxlint-disable-next-line no-await-in-loop -- as above
      await changed({ editedAt: 20, reactions, text: "On Tuesday" });
      const line = reactButton()!.closest(
        light ? ".lvm__reactions" : ".msg__tools"
      );
      expect(line!.contains(editButton()!)).toBeTruthy();
      expect(line!.contains(deleteButton()!)).toBeTruthy();
      expect(row(mine.id)!.querySelector(".reaction")).not.toBeNull();
      // oxlint-disable-next-line no-await-in-loop -- as above
      await changed({ deletedAt: 30, text: "" });
      expect(row(mine.id)!.querySelector(".reaction")).toBeNull();
      expect(reactButton()).toBeNull();
    }
  });

  it("are the ones it has now, whatever a page on its way still brings", async () => {
    const page = [{ ...mine, reactions }];
    const read = async (then: () => Promise<void>) => {
      await show([theirs], { served, since: 11 });
      let arrive: (page: Message[]) => void = noop;
      inThread.mockReturnValueOnce(
        new Promise((resolve) => {
          arrive = resolve;
        })
      );
      let done: Promise<void> | undefined;
      await act(async () => {
        done = store.loadThread(mine.id);
      });
      await then();
      await act(async () => {
        arrive(page);
        await done;
      });
      return row(mine.id)!;
    };
    const both = await read(async () => {
      await changed({ editedAt: 20, reactions, text: "On Tuesday" });
      await reacted();
    });
    expect(both.textContent).toContain("On Tuesday");
    expect(both.querySelector(".reactions")!.textContent).toContain("🎉");
    const none = await read(async () => {
      await reacted();
      await changed({ deletedAt: 20, text: "" });
    });
    expect(none.textContent).toContain(L("ui.ownMessage.deleted"));
    expect(none.querySelector(".reactions")).toBeNull();
  });
});

describe("what was read before the change", () => {
  it("shows a page of the history that was on its way with the words as they are now", async () => {
    let arrive: (page: Result<"olderMessages">) => void = noop;
    older.mockReturnValue(
      new Promise((resolve) => {
        arrive = resolve;
      })
    );
    await show([theirs], { since: 11 });
    const shown = await changedOnTheWay(
      async () => {
        await store.loadOlder(room.id);
      },
      () => {
        arrive({ messages: [mine], since: 0 });
      }
    );
    expect(shown).toContain("On Tuesday");
    expect(shown).not.toContain(mine.text);
    expect(older).toHaveBeenCalledOnce();
  });

  it("does the same with a thread", async () => {
    await show([theirs], { since: 11 });
    let arrive: (page: Message[]) => void = noop;
    inThread.mockReturnValueOnce(
      new Promise((resolve) => {
        arrive = resolve;
      })
    );
    const shown = await changedOnTheWay(
      async () => {
        await store.loadThread(mine.id);
      },
      () => {
        arrive([mine]);
      }
    );
    expect(shown).toContain("On Tuesday");
    expect(shown).not.toContain(mine.text);
  });

  it("believes a page read after the change, and the page opened again", async () => {
    await show([theirs]);
    await changed({ editedAt: 20, text: "On Tuesday" });
    expect(row(mine.id)).toBeNull();
    const last = { ...mine, editedAt: 30, text: "On Friday" };
    inThread.mockResolvedValueOnce([last]);
    await act(async () => {
      await store.loadThread(mine.id);
    });
    expect(row(mine.id)!.textContent).toContain("On Friday");
    await show([last]);
    expect(row(mine.id)!.textContent).toContain("On Friday");
  });

  it("says nothing of a conversation the person lost", async () => {
    await show([mine]);
    await news({ type: "conversation_removed", id: room.id });
    await changed({ editedAt: 20, text: "On Tuesday" });
    expect(JSON.stringify(store.getState().messages)).not.toContain("Tuesday");
  });
});
