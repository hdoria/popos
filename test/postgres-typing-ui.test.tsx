// Who is writing (docs/postgres-typing.md): the real field, store and account page, with the server replaced at the RPC
// boundary and the clock held by the test.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import { L } from "../src/shared/lang";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type { Conversation, Message } from "../src/shared/types";
import { TYPING } from "../src/shared/typing";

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

const START = 1_700_000_000_000;
const room: Conversation = {
  id: "room",
  kind: "channel",
  members: [],
  name: "planning",
};
const hall: Conversation = { ...room, id: "hall", name: "hall" };
const dm: Conversation = {
  id: "desk-dm",
  kind: "dm",
  members: ["desk"],
  name: "desk",
  owner: "me",
};
const opening: Message = {
  id: "m-1",
  conversationId: "room",
  author: { kind: "person", id: "me" },
  at: START - 60_000,
  text: "The meeting is on Monday",
};
const me = { about: "", id: "me", name: "Alex", role: "member" } as const;
const people = [
  me,
  { about: "", id: "noa", name: "Noa", role: "member" },
  { about: "", id: "rui", name: "Rui", role: "member" },
  { about: "", id: "bia", name: "Bia", role: "member" },
] as const;
const methods: Method[] = [
  "inbox",
  "markRead",
  "peopleAndRoles",
  "sendMessage",
  "setMyName",
  "setMyTheme",
  "setMyTyping",
  "typing",
];

let emit: (e: CoreEvent) => void = noop;
let snapshot: Result<"snapshot">;
const typing = vi.fn<(where: Params<"typing">) => Promise<void>>();
const send = vi.fn<(message: Params<"sendMessage">) => Promise<void>>();
const hide = vi.fn<(asked: Params<"setMyTyping">) => Promise<void>>();
type Answers = {
  [M in Method]?: (params: Params<M>) => Promise<Result<M>>;
};
const answers: Answers = {
  inbox: async () => await Promise.resolve({ approvals: [], questions: [] }),
  markRead: async () => {
    await Promise.resolve();
  },
  peopleAndRoles: async () =>
    await Promise.resolve({
      access: { ...me, permissions: ["post"], roles: [] },
      members: [],
      people: [...people],
      roles: [],
    }),
  sendMessage: async (message) => {
    await send(message);
  },
  setMyTyping: async (asked) => {
    await hide(asked);
  },
  snapshot: async () => await Promise.resolve(snapshot),
  typing: async (where) => {
    await typing(where);
  },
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
const { Composer } =
  await import("../src/renderer/src/components/Conversation");
const { PeopleRolesPage } =
  await import("../src/renderer/src/components/PeopleRoles");
const store = await import("../src/renderer/src/store");

let root: Root;
let minute = START;
beforeEach(() => {
  // Each a while after the one before, so what a page said there doesn't count here.
  minute += 60_000;
  // Not the animation frames: here they are setTimeout, and gsap, which the page
  // brings, would stop one kind of timer with the other's clear.
  vi.useFakeTimers({
    now: minute,
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  typing.mockReset().mockResolvedValue(undefined);
  hide.mockReset().mockResolvedValue(undefined);
  send.mockReset().mockResolvedValue(undefined);
  root = createRoot(document.querySelector("#root")!);
});
const pass = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
afterEach(async () => {
  // Whoever was still writing goes, and so does what the page waited before saying it again.
  await pass(TYPING.shownMs + TYPING.everyMs);
  await act(async () => {
    root.unmount();
  });
  vi.useRealTimers();
});

// A field in each place, the one of the thread beside the channel's.
async function show(
  places: [conversationId: string, threadId?: string][] = [["room"]],
  { hidden, served = methods }: { hidden?: boolean; served?: Method[] } = {}
) {
  snapshot = postgresSnapshot(
    {
      agents: [],
      boardReplies: [],
      conversations: [room, hall, dm],
      former: [],
      managesAgents: false,
      messages: [opening],
      pendingDms: [],
      people: [...people],
      you: "me",
    },
    {
      installation: "Team",
      methods: served,
      name: "Alex",
      prefs: {
        language: "en",
        ...(hidden === undefined ? {} : { typingHidden: hidden }),
      },
    }
  );
  await act(async () => {
    await store.start();
  });
  await act(async () => {
    root.render(
      places.map(([conversationId, threadId]) => (
        <Composer
          key={`${conversationId} ${threadId}`}
          conversationId={conversationId}
          members={[]}
          placeholder=""
          {...(threadId === undefined ? {} : { threadId })}
        />
      ))
    );
  });
}
const lines = () =>
  [...document.querySelectorAll(".composer-wrap")].map(
    (field) => field.querySelector(".typing-line__words")?.textContent
  );
const faces = () =>
  [...document.querySelectorAll(".typing-line .avatar")].map(
    (face) => face.querySelector("img")?.getAttribute("src") ?? face.textContent
  );
const writes = async (
  personId: string,
  where: { at?: number; conversationId?: string; threadId?: string } = {}
) => {
  await act(async () => {
    emit({
      at: Date.now(),
      conversationId: "room",
      personId,
      type: "typing",
      ...where,
    });
  });
};
const arrives = async (message: Partial<Message>) => {
  await act(async () => {
    emit({
      message: {
        author: { kind: "person", id: "noa" },
        at: Date.now(),
        conversationId: "room",
        id: `m-${Math.random()}`,
        text: "On my way",
        ...message,
      },
      type: "message",
    });
  });
};
const type = async (text: string, field = 0) => {
  const el = document.querySelectorAll("textarea")[field]!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype,
      "value"
    )!.set!.call(el, text);
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
};

const sends = async (text: string, threadId?: string) => {
  await act(async () => {
    await store.sendMessage("room", text, [], threadId);
  });
};

// The account page, and the choice in it.
const openAccount = async (options: Parameters<typeof show>[1] = {}) => {
  await show([], options);
  await act(async () => {
    root.render(<PeopleRolesPage />);
  });
  await pass(1);
};
const choice = () =>
  document.querySelector<HTMLButtonElement>(
    `[aria-label="${L("ui.typingLine.showMine")}"]`
  );
const press = async () => {
  await act(async () => {
    choice()!.click();
  });
};
const saved = async (typingHidden: boolean) => {
  await act(async () => {
    emit({
      settings: { ...store.getState().settings, typingHidden },
      type: "settings",
    });
  });
};

describe("who else is writing", () => {
  it("names one, two, and then how many, whoever began first ahead", async () => {
    await show();
    expect(lines()).toStrictEqual([undefined]);
    await writes("noa");
    expect(lines()).toStrictEqual(["Noa is writing…"]);
    await writes("bia");
    await writes("noa");
    expect(lines()).toStrictEqual(["Noa and Bia are writing…"]);
    await writes("rui");
    expect(lines()).toStrictEqual(["3 people are writing…"]);
  });

  it("shows their faces beside the names, a picture where they chose one, and three at most", async () => {
    await show();
    const picture = "data:image/webp;base64,UklGRhoAAABXRUJQ";
    const eve = { about: "", id: "eve", name: "Eve", role: "member" } as const;
    await act(async () => {
      emit({
        people: [
          ...people.map((p) => (p.id === "noa" ? { ...p, picture } : p)),
          eve,
        ],
        type: "people",
      });
    });
    await writes("noa");
    await writes("rui");
    expect(faces()).toStrictEqual([picture, "R"]);
    await writes("bia");
    await writes("eve");
    expect(faces()).toStrictEqual([picture, "R", "B"]);
    expect(lines()).toStrictEqual(["4 people are writing…"]);
  });

  it("goes by itself when nothing more is said of them, each at their time", async () => {
    await show();
    await writes("noa");
    await pass(3000);
    await writes("bia");
    await pass(TYPING.shownMs - 3001);
    expect(lines()).toStrictEqual(["Noa and Bia are writing…"]);
    await pass(1);
    expect(lines()).toStrictEqual(["Bia is writing…"]);
    await writes("bia");
    await pass(TYPING.shownMs - 1);
    expect(lines()).toStrictEqual(["Bia is writing…"]);
    await pass(1);
    expect(lines()).toStrictEqual([undefined]);
  });

  it("goes with their message, and only with theirs, from there", async () => {
    await show([["room"], ["room", opening.id]]);
    await writes("noa");
    await writes("bia");
    await arrives({ threadId: opening.id });
    await arrives({ author: { kind: "agent", id: "noa" } });
    await arrives({ author: { kind: "person", id: "rui" } });
    await arrives({ conversationId: "hall" });
    expect(lines()).toStrictEqual(["Noa and Bia are writing…", undefined]);
    await arrives({});
    expect(lines()).toStrictEqual(["Bia is writing…", undefined]);
    // Writing again after it.
    await pass(1);
    await writes("noa");
    expect(lines()).toStrictEqual(["Bia and Noa are writing…", undefined]);
  });

  it("isn't told of someone whose message came first", async () => {
    await show([["room"], ["room", opening.id]]);
    const at = Date.now();
    await pass(5);
    await arrives({ threadId: opening.id });
    await writes("noa", { at, threadId: opening.id });
    expect(lines()).toStrictEqual([undefined, undefined]);
    await arrives({ author: { kind: "person", id: "bia" } });
    await writes("noa", { at });
    expect(lines()).toStrictEqual(["Noa is writing…", undefined]);
  });

  it("stays where they write: a thread apart from its channel, and each channel from the others", async () => {
    await show([["room"], ["room", opening.id], ["hall"]]);
    await writes("noa", { threadId: opening.id });
    await writes("bia", { conversationId: "hall" });
    expect(lines()).toStrictEqual([
      undefined,
      "Noa is writing…",
      "Bia is writing…",
    ]);
  });
});

describe("someone who leaves while they write", () => {
  it("goes at once with their access, or with the channel", async () => {
    await show();
    await writes("noa");
    await writes("bia");
    await writes("rui");
    await act(async () => {
      emit({ people: people.filter((p) => p.id !== "noa"), type: "people" });
    });
    expect(lines()).toStrictEqual(["Bia and Rui are writing…"]);
    const here = ["me", "rui"].map((id) => ({ id, since: START }));
    await act(async () => {
      emit({ conversation: { ...room, people: here }, type: "conversation" });
    });
    expect(lines()).toStrictEqual(["Rui is writing…"]);
    await act(async () => {
      emit({
        conversation: { ...room, people: here.slice(0, 1) },
        type: "conversation",
      });
    });
    expect(lines()).toStrictEqual([undefined]);
  });
});

describe("when I am writing", () => {
  it("says so once every while, in each place, and not for opening it", async () => {
    await show([["room"], ["room", opening.id]]);
    await pass(100);
    expect(typing).not.toHaveBeenCalled();
    await type("O");
    await type("On");
    await type("On", 1);
    await pass(TYPING.everyMs - 1);
    await type("On ");
    expect(typing.mock.calls).toStrictEqual([
      [{ conversationId: "room" }],
      [{ conversationId: "room", threadId: opening.id }],
    ]);
    await pass(1);
    await type("On m");
    expect(typing).toHaveBeenCalledTimes(3);
    expect(typing).toHaveBeenLastCalledWith({ conversationId: "room" });
  });

  it("says it sooner after my message, which took the line with it", async () => {
    await show([["room"], ["room", opening.id]]);
    await type("On my way");
    await type("Fine", 1);
    await pass(500);
    send.mockRejectedValueOnce(new Error("Not now"));
    await sends("On my way");
    expect(store.getState().toasts).toHaveLength(1);
    await pass(TYPING.nextMs - 500);
    await type("On my way!");
    // It didn't go: what was said of it still stands.
    expect(typing).toHaveBeenCalledTimes(2);
    await sends("On my way");
    await type("N");
    await type("Fine!", 1);
    expect(typing).toHaveBeenCalledTimes(3);
    expect(typing).toHaveBeenLastCalledWith({ conversationId: "room" });
    // And then as always.
    await pass(TYPING.everyMs - 1);
    await type("Ne");
    expect(
      typing.mock.calls.filter(([where]) => where.threadId === undefined)
    ).toHaveLength(2);
  });

  it("says it sooner only where the message went", async () => {
    await show([["room"], ["room", opening.id]]);
    await type("On my way");
    await type("Fine", 1);
    await sends("Fine", opening.id);
    await pass(TYPING.nextMs);
    await type("On my way!");
    expect(typing).toHaveBeenCalledTimes(2);
    await type("N", 1);
    expect(typing).toHaveBeenCalledTimes(3);
    expect(typing).toHaveBeenLastCalledWith({
      conversationId: "room",
      threadId: opening.id,
    });
  });

  it("waits a little even after my message, as the server would not tell it again", async () => {
    await show();
    await type("Yes");
    await sends("Yes");
    await pass(TYPING.nextMs - 1);
    await type("A");
    expect(typing).toHaveBeenCalledOnce();
    await pass(1);
    await type("An");
    expect(typing).toHaveBeenCalledTimes(2);
  });

  it("says nothing for a field emptied, with an agent in private, or from whoever hides it", async () => {
    await show([["room"], ["desk-dm"]]);
    await type("  ");
    await type("Hello", 1);
    expect(typing).not.toHaveBeenCalled();
    await show([["room"]], { hidden: true });
    await type("Hello");
    expect(typing).not.toHaveBeenCalled();
    // The others still show.
    await writes("noa");
    expect(lines()).toStrictEqual(["Noa is writing…"]);
  });

  it("asks nothing of a server that doesn't tell the others", async () => {
    await show([["room"]], { served: ["inbox", "markRead"] });
    await type("Hello");
    expect(typing).not.toHaveBeenCalled();
  });

  it("goes on writing when it can't be said", async () => {
    typing.mockRejectedValue(new Error("Unavailable"));
    await show();
    await type("Hello");
    expect(document.querySelector("textarea")!.value).toBe("Hello");
    expect(store.getState().toasts).toStrictEqual([]);
  });
});

describe("hiding it", () => {
  it("begins shown, and changes once the server says so", async () => {
    await openAccount();
    expect(choice()!.getAttribute("aria-checked")).toBe("true");
    await press();
    expect(hide.mock.calls).toStrictEqual([[{ hidden: true }]]);
    expect(choice()!.getAttribute("aria-checked")).toBe("true");
    await saved(true);
    expect(choice()!.getAttribute("aria-checked")).toBe("false");
    await press();
    expect(hide).toHaveBeenLastCalledWith({ hidden: false });
    await saved(false);
    expect(choice()!.getAttribute("aria-checked")).toBe("true");
  });

  it("says why when it wasn't saved, and never looks hidden then", async () => {
    hide.mockRejectedValue(new Error("Not today"));
    await openAccount();
    await press();
    expect(choice()!.getAttribute("aria-checked")).toBe("true");
    expect(store.getState().toasts.at(-1)?.text).toBe(
      `${L("ui.store.iCouldntSaveTheSetting")} Not today`
    );
  });

  it("isn't offered by a server that doesn't tell the others", async () => {
    await openAccount({
      served: ["peopleAndRoles", "setMyName", "setMyTheme"],
    });
    expect(document.querySelector(".people-roles")).not.toBeNull();
    expect(choice()).toBeNull();
  });
});
