// A team's board on the page (src/renderer/src/components/TeamBoard.tsx and
// what it opens), with the real store over a server of the test's own: when it
// is read again, what a refusal, a late answer or someone else's change leaves
// on the screen, and what is sent. Who may see which board is the server's:
// test/postgres-team-board.test.ts. Made-up people.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { postgresSnapshot } from "../src/server/postgres-chat";
import { L, setLang } from "../src/shared/lang";
import type { CoreEvent, Method, Params, Result } from "../src/shared/rpc";
import type {
  TeamBoard,
  TeamBoardCard,
  TeamCardComment,
} from "../src/shared/team-board";

const noop = (): void => {};
const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(document, { oninput: null });
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } });
// What a text area starts with, which linkedom doesn't have.
Object.defineProperty(window.HTMLTextAreaElement.prototype, "defaultValue", {
  get(this: HTMLElement) {
    return this.textContent;
  },
  set(this: HTMLElement, text: string) {
    this.textContent = text;
  },
});
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  cancelAnimationFrame: clearTimeout,
  document,
  localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
  matchMedia: () => ({
    addEventListener() {},
    matches: false,
    removeEventListener() {},
  }),
  requestAnimationFrame: (then: () => void) => setTimeout(then, 0),
  window,
});

// Where the keyboard is, which linkedom doesn't follow either: on the page when
// what had it goes away.
let focused: HTMLElement | undefined;
const focusOn = (el: HTMLElement): void => {
  focused = el;
};
Object.defineProperty(document, "activeElement", {
  get: () => (focused?.isConnected === true ? focused : document.body),
});
Object.assign(window.HTMLElement.prototype, {
  focus(this: HTMLElement) {
    focusOn(this);
  },
});

type Answers = {
  [M in Method]?: (p: Params<M>) => Result<M> | Promise<Result<M>>;
};
let answers: Answers = {};
const calls: [Method, unknown][] = [];
async function fakeCall<M extends Method>(
  method: M,
  ...[p]: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> {
  calls.push([method, p]);
  const answer: Answers[M] = answers[method];
  if (answer === undefined) {
    throw new Error(`Nothing answers ${method}`);
  }
  return await answer(p!);
}
let emit: (event: CoreEvent) => void = noop;
vi.mock(import("../src/renderer/src/rpc"), () => ({
  call: fakeCall,
  connect: async (apply: typeof emit) => {
    emit = apply;
    await Promise.resolve();
  },
  disconnect() {},
}));
// What the page says in passing.
const said: string[] = [];
vi.mock(import("../src/renderer/src/store"), async (original) => ({
  ...(await original()),
  toast: (text: string) => {
    said.push(text);
  },
}));

// Whoever is asked if they are sure is.
vi.mock(import("../src/renderer/src/components/Dialogs"), async (original) => ({
  ...(await original()),
  confirmDialog: async () => await Promise.resolve(true),
}));

const { createRoot } = await import("react-dom/client");
const { BoardPicker } =
  await import("../src/renderer/src/components/BoardPicker");
const { TeamBoardPage } =
  await import("../src/renderer/src/components/TeamBoard");
const { hashToView, viewToHash } = await import("../src/renderer/src/address");
const { Refused } = await import("../src/renderer/src/rpc-errors");
const { setServed } = await import("../src/renderer/src/served");
const store = await import("../src/renderer/src/store");
const { dayOf, isLate, middayOf, withChanges, withMoved } =
  await import("../src/renderer/src/team-board");

const METHODS: Method[] = [
  "moveTeamCard",
  "removeTask",
  "removeTeamCard",
  "removeTeamCardComment",
  "saveTask",
  "saveTeamCard",
  "saveTeamCardComment",
  "setTeamColumns",
  "tasks",
  "teamBoard",
  "teamBoards",
];
const PEOPLE = [
  { about: "", id: "me", name: "Ana Prado", role: "member" as const },
  { about: "", id: "bia", name: "Bia Lopes", role: "member" as const },
];

const card = (id: string, columnId: string, title: string): TeamBoardCard => ({
  columnId,
  createdAt: 1,
  createdBy: "bia",
  id,
  title,
});
const start = (): TeamBoard => ({
  cards: [
    card("quote", "todo", "Send the quote"),
    card("call", "todo", "Call back"),
    card("sign", "doing", "Sign the contract"),
  ],
  columns: [
    { id: "todo", starting: "todo" },
    { id: "doing", starting: "doing" },
    { id: "done", name: "Delivered", starting: "done" },
  ],
  id: "sales",
  name: "Sales",
  people: ["me", "bia"],
  right: "columns",
});

let root: Root;
// The server's board now, and what it gives only of the card that is open.
let board = start();
let notes: Record<string, string | undefined> = {};
let talk: Record<string, TeamCardComment[] | undefined> = {};
const read = (opened?: string): TeamBoard => {
  const found = board.cards.find((c) => c.id === opened);
  return structuredClone({
    ...board,
    cards: board.cards.map((c) => ({ ...c, comments: talk[c.id]?.length })),
    open:
      found === undefined
        ? undefined
        : {
            comments: talk[found.id] ?? [],
            id: found.id,
            notes: notes[found.id],
          },
  });
};

const settle = async (what: () => void): Promise<void> => {
  await act(async () => {
    what();
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  });
};
const news = async (): Promise<void> => {
  await settle(() => {
    emit({ id: "sales", type: "team_board" });
  });
};
// As App shows it.
const Page = (): ReactNode => {
  const view = store.useStore((s) => s.view);
  if (view?.kind !== "board") {
    return null;
  }
  return view.team === undefined ? (
    <BoardPicker />
  ) : (
    <TeamBoardPage id={view.team} key={view.team} />
  );
};
const find = (selector: string): HTMLElement => {
  const found = document.querySelector<HTMLElement>(selector);
  if (found === null) {
    throw new Error(`nothing matches ${selector}`);
  }
  return found;
};
const typed = (selector: string): unknown =>
  Reflect.get(find(selector), "value");
const column = (i: number): string[] => {
  const at = document.querySelectorAll(".tb-column").item(i);
  return [...at.querySelectorAll(".bd-c-title")].map((el) => el.textContent);
};
const send = (el: Element, type: string): void => {
  el.dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true }));
};
const fire = async (el: Element, type: string): Promise<void> => {
  await settle(() => {
    send(el, type);
  });
};
const type = async (el: Element, value: string): Promise<void> => {
  if (!el.hasAttribute("type")) {
    el.setAttribute("type", "text");
  }
  await settle(() => {
    // React writes the value itself, so the new one goes in under it.
    Reflect.set(Reflect.getPrototypeOf(el) ?? el, "value", value, el);
    send(el, "input");
  });
};
const pick = async (el: Element, value: string): Promise<void> => {
  await settle(() => {
    Object.defineProperty(el, "value", { configurable: true, value });
    send(el, "change");
  });
};
const press = async (words: string): Promise<void> => {
  const button = [...document.querySelectorAll("button")].find(
    (b) => b.textContent === words || b.getAttribute("aria-label") === words
  );
  if (button === undefined) {
    throw new Error(`no button ${words}`);
  }
  await fire(button, "click");
};
const notYours = (): never => {
  throw new Refused("Not yours", "not-allowed");
};
const asked = (method: Method): unknown[] =>
  calls.filter(([m]) => m === method).map(([, p]) => p);

const open = async (team?: string): Promise<void> => {
  store.navigate({ kind: "board", team });
  await settle(() => {
    root.render(<Page />);
  });
};

describe("a team's board on the page", () => {
  beforeEach(async () => {
    setLang("en");
    board = start();
    notes = { quote: "By email" };
    talk = {
      quote: [
        { createdAt: 1, id: "hers", personId: "bia", text: "To <b>whom</b>?" },
        { createdAt: 2, id: "mine", personId: "me", text: "The bakery" },
      ],
    };
    answers = {
      moveTeamCard: ({ before, column: to, id }) => {
        board = withMoved(board, id, to, before);
      },
      removeTeamCard: ({ id }) => {
        board = { ...board, cards: board.cards.filter((c) => c.id !== id) };
      },
      removeTeamCardComment: ({ card: on, id }) => {
        talk[on] = talk[on]?.filter((c) => c.id !== id);
      },
      saveTeamCard: ({ card: { id, ...changes } }) => {
        if (id === undefined) {
          const made = card("new", "todo", changes.title ?? "");
          board = { ...board, cards: [made, ...board.cards] };
          return made;
        }
        board = withChanges(board, id, changes);
        notes[id] =
          changes.notes === undefined
            ? notes[id]
            : (changes.notes ?? undefined);
        return { ...board.cards.find((c) => c.id === id)!, notes: notes[id] };
      },
      saveTeamCardComment: ({ card: on, id, text }) => {
        const now = talk[on] ?? [];
        const made = { createdAt: 3, id: id ?? "new", personId: "me", text };
        talk[on] =
          id === undefined
            ? [...now, made]
            : now.map((c) => (c.id === id ? { ...made, editedAt: 4 } : c));
        return made;
      },
      setTeamColumns: () => board.columns,
      snapshot: () =>
        postgresSnapshot(
          {
            agents: [],
            boardReplies: [],
            conversations: [],
            former: [],
            managesAgents: false,
            messages: [],
            pendingDms: [],
            people: PEOPLE,
            you: "me",
          },
          {
            agents: { manage: false, service: "unavailable" },
            installation: "Team",
            methods: METHODS,
            name: "Ana Prado",
            prefs: { language: "en" },
          }
        ),
      tasks: () => [],
      teamBoard: ({ card: opened }) => read(opened),
      teamBoards: () => [{ id: "sales", name: board.name }],
    };
    await store.start();
    root = createRoot(find("#root"));
    calls.length = 0;
    said.length = 0;
  });
  afterEach(async () => {
    await settle(() => {
      root.unmount();
    });
    setServed({});
  });

  it("goes from my own board to a team's, and an address leads back to it", async () => {
    await open();
    expect(find("select").textContent).toContain("Sales");
    await pick(find("select"), "sales");
    expect(store.getState().view).toStrictEqual({
      kind: "board",
      team: "sales",
    });
    expect(find("h1").textContent).toBe("Sales");
    expect([column(0), column(1), column(2)]).toStrictEqual([
      ["Send the quote", "Call back"],
      ["Sign the contract"],
      [],
    ]);
    expect(
      [...document.querySelectorAll("h2")].map((h) => h.textContent)
    ).toStrictEqual([L("ui.board.toDo"), L("ui.board.doing"), "Delivered"]);
    const hash = viewToHash({ kind: "board", team: "a/b" });
    expect(hashToView(hash ?? "")).toStrictEqual({
      kind: "board",
      team: "a/b",
    });
    expect(hashToView("#/board")).toStrictEqual({ kind: "board" });
  });

  it("shows no way to a team's board when there is none, or the server has none", async () => {
    answers.teamBoards = () => [];
    await open();
    expect(document.querySelector("select")).toBeNull();
    setServed({
      postgres: { methods: METHODS.filter((m) => m !== "teamBoards") },
    });
    calls.length = 0;
    await settle(() => {
      emit({ people: structuredClone(PEOPLE), type: "people" });
    });
    expect(asked("teamBoards")).toStrictEqual([]);
  });

  it("reads the board again on its own news and on the people's, and not on another team's", async () => {
    await open("sales");
    expect(asked("teamBoard")).toHaveLength(1);
    await settle(() => {
      emit({ id: "other", type: "team_board" });
    });
    expect(asked("teamBoard")).toHaveLength(1);
    board = withMoved(board, "call", "doing", "sign");
    await news();
    expect(column(1)).toStrictEqual(["Call back", "Sign the contract"]);
    await settle(() => {
      emit({ people: structuredClone(PEOPLE), type: "people" });
    });
    expect(asked("teamBoard")).toHaveLength(3);
  });

  it("keeps the newest of two reads, whichever answers last", async () => {
    await open("sales");
    const old = structuredClone(board);
    let late = noop;
    answers.teamBoard = async () =>
      await new Promise((resolve) => {
        late = () => {
          resolve(old);
        };
      });
    await news();
    board = withMoved(board, "call", "doing");
    answers.teamBoard = () => structuredClone(board);
    await news();
    await settle(late);
    expect(column(1)).toStrictEqual(["Sign the contract", "Call back"]);
  });

  it("leaves for my own board once the team's isn't mine to see", async () => {
    await open("sales");
    answers.teamBoard = () => {
      throw new Refused("Not yours", "not-allowed");
    };
    await settle(() => {
      emit({ people: structuredClone(PEOPLE), type: "people" });
    });
    expect(store.getState().view).toStrictEqual({ kind: "board" });
    expect(said).toStrictEqual(["Not yours"]);
  });

  it("keeps the last board when a read fails, and reads it again when asked", async () => {
    await open("sales");
    const { teamBoard } = answers;
    answers.teamBoard = () => {
      throw new Error("offline");
    };
    await news();
    expect(column(0)).toHaveLength(2);
    expect(find('[role="alert"]').textContent).toContain(
      L("ui.peopleRoles.couldntLoad")
    );
    answers.teamBoard = teamBoard;
    await press(L("ui.peopleRoles.tryAgain"));
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("adds a card once, and keeps its words when the server refuses", async () => {
    await open("sales");
    const { saveTeamCard } = answers;
    answers.saveTeamCard = () => {
      throw new Refused("Full", "limit");
    };
    await type(find(".bd-add input"), " Print it ");
    await fire(find(".bd-add"), "submit");
    expect(said).toStrictEqual(["Full"]);
    expect(typed(".bd-add input")).toBe(" Print it ");
    answers.saveTeamCard = saveTeamCard;
    calls.length = 0;
    await settle(() => {
      send(find(".bd-add"), "submit");
      send(find(".bd-add"), "submit");
    });
    expect(asked("saveTeamCard")).toStrictEqual([
      { card: { title: "Print it" }, team: "sales" },
    ]);
    expect(column(0)[0]).toBe("Print it");
    expect(typed(".bd-add input")).toBe("");
  });

  it("saves the words with the ones they replace, and asks when someone changed those", async () => {
    await open("sales");
    await fire(find('[data-card="quote"]'), "click");
    await type(find(".title-in"), "Send two quotes");
    board = withChanges(board, "quote", { title: "Send it now" });
    notes.quote = "By post";
    await news();
    // What I am typing stays over what arrives.
    expect(typed(".title-in")).toBe("Send two quotes");
    const { saveTeamCard } = answers;
    answers.saveTeamCard = () => {
      throw new Refused("Changed", "changed");
    };
    await fire(find(".title-in"), "focusout");
    expect(asked("saveTeamCard")).toStrictEqual([
      {
        card: { id: "quote", title: "Send two quotes" },
        team: "sales",
        was: { notes: "By email", title: "Send the quote" },
      },
    ]);
    expect(find(".tb-clash").textContent).toContain("Send it now");
    // Nothing closes until one of the two is picked.
    await press(L("ui.board.close"));
    expect(typed(".title-in")).toBe("Send two quotes");

    answers.saveTeamCard = saveTeamCard;
    calls.length = 0;
    await press(L("ui.teamBoard.keepMine"));
    // The notes I had not touched stay as they left them.
    expect(asked("saveTeamCard")).toStrictEqual([
      {
        card: { id: "quote", title: "Send two quotes" },
        team: "sales",
        was: { notes: "By post", title: "Send it now" },
      },
    ]);
    expect(document.querySelector(".tb-clash")).toBeNull();
    await press(L("ui.board.close"));
    expect(document.querySelector(".bd-side")).toBeNull();
    expect(column(0)[0]).toBe("Send two quotes");
    expect(asked("saveTeamCard")).toHaveLength(1);
  });

  it("saves what I typed meanwhile over what it had just sent, never against myself", async () => {
    await open("sales");
    await fire(find('[data-card="call"]'), "click");
    const { saveTeamCard } = answers;
    let go = noop;
    answers.saveTeamCard = async (p) =>
      await new Promise((resolve) => {
        go = () => {
          resolve(saveTeamCard!(p));
        };
      });
    const leave = async (title: string): Promise<void> => {
      await type(find(".title-in"), title);
      await fire(find(".title-in"), "focusout");
    };
    await leave("Call her");
    await leave("Call her now");
    expect(asked("saveTeamCard")).toHaveLength(1);
    await settle(go);
    await settle(go);
    // Where there are no notes the field is empty, and that is what was read.
    expect(asked("saveTeamCard")).toStrictEqual([
      {
        card: { id: "call", title: "Call her" },
        team: "sales",
        was: { notes: "", title: "Call back" },
      },
      {
        card: { id: "call", title: "Call her now" },
        team: "sales",
        was: { notes: "", title: "Call her" },
      },
    ]);
    expect(document.querySelector(".tb-clash")).toBeNull();
    expect(column(0)[1]).toBe("Call her now");
  });

  it("lets go of a card someone else moves, and keeps the one being written, when the columns change", async () => {
    await open("sales");
    await type(find(".bd-add input"), "Print it");
    await settle(() => {
      const lifted = new window.Event("dragstart", { bubbles: true });
      const dataTransfer = { effectAllowed: "", setData: noop };
      find('[data-card="call"]').dispatchEvent(
        Object.assign(lifted, { dataTransfer })
      );
    });
    expect(find('[data-card="call"]').className).toContain("ghost");
    board = withMoved(board, "call", "doing");
    board = { ...board, columns: board.columns.toReversed() };
    await news();
    expect(find('[data-card="call"]').className).not.toContain("ghost");
    expect(find(".tb-column").textContent).toContain("Delivered");
    expect(typed(".bd-add input")).toBe("Print it");
  });

  it("gives up my words for the ones someone else left", async () => {
    await open("sales");
    await fire(find('[data-card="quote"]'), "click");
    await type(find(".title-in"), "Send two quotes");
    board = withChanges(board, "quote", { title: "Send it now" });
    answers.saveTeamCard = () => {
      throw new Refused("Changed", "changed");
    };
    await fire(find(".title-in"), "focusout");
    await press(L("ui.teamBoard.keepTheirs"));
    expect(typed(".title-in")).toBe("Send it now");
    calls.length = 0;
    await press(L("ui.board.close"));
    expect(asked("saveTeamCard")).toStrictEqual([]);
    expect(document.querySelector(".bd-side")).toBeNull();
  });

  it("sends only what changed of who, when and where, and puts it back when refused", async () => {
    await open("sales");
    await fire(find('[data-card="call"]'), "click");
    const [where, who] = document.querySelectorAll(".bd-form select");
    await pick(who!, "bia");
    const due = find('input[type="date"]');
    // A year arrives one figure at a time.
    await type(due, "0202-01-15");
    await type(due, "2027-01-15");
    expect(asked("saveTeamCard")).toStrictEqual([
      { card: { id: "call", personId: "bia" }, team: "sales", was: undefined },
      {
        card: { dueAt: new Date(2027, 0, 15, 12).getTime(), id: "call" },
        team: "sales",
        was: undefined,
      },
    ]);
    // A screen reader hears whose it is and by when.
    expect(find('[data-card="call"]').getAttribute("aria-label")).toMatch(
      /^Call back, Bia Lopes, .*15/u
    );
    answers.moveTeamCard = () => {
      throw new Refused("Gone", "not-found");
    };
    await pick(where!, "doing");
    expect(asked("moveTeamCard")).toStrictEqual([
      { column: "doing", id: "call", team: "sales" },
    ]);
    expect(said).toStrictEqual(["Gone"]);
    expect(column(1)).toStrictEqual(["Sign the contract"]);
  });

  it("shows how many comments a card has, and what was said as plain text", async () => {
    await open("sales");
    const counted = L("ui.teamBoard.commentCount", { comments: 2 });
    expect(find('[data-card="quote"]').getAttribute("aria-label")).toContain(
      counted
    );
    expect(find('[data-card="quote"] .tb-count').textContent).toBe("2");
    expect(document.querySelector('[data-card="call"] .tb-count')).toBeNull();
    // Of a card nobody opened, the page has neither the notes nor the words.
    expect(asked("teamBoard")).toStrictEqual([
      { card: undefined, team: "sales" },
    ]);
    await fire(find('[data-card="quote"]'), "click");
    expect(asked("teamBoard").at(-1)).toStrictEqual({
      card: "quote",
      team: "sales",
    });
    expect(typed(".bd-side textarea")).toBe("By email");
    expect(find('[data-comment="hers"] p').textContent).toBe("To <b>whom</b>?");
    expect(document.querySelector('[data-comment="hers"] p b')).toBeNull();
    expect(find('[data-comment="hers"] .tb-said-by').textContent).toContain(
      "Bia Lopes"
    );
    // Someone else's news brings what they said to the card that is open.
    talk.quote?.push({ createdAt: 5, id: "last", text: "Done" });
    await news();
    expect(find('[data-comment="last"]').textContent).toContain(
      L("ui.store.someone")
    );
  });

  it("sends a comment once, and keeps it when it is refused or the card is closed", async () => {
    await open("sales");
    await fire(find('[data-card="call"]'), "click");
    const { saveTeamCardComment } = answers;
    answers.saveTeamCardComment = () => {
      throw new Refused("Full", "limit");
    };
    await type(find(".tb-say textarea"), " At noon ");
    await fire(find(".tb-say"), "submit");
    expect(said).toStrictEqual(["Full"]);
    expect(typed(".tb-say textarea")).toBe(" At noon ");
    await press(L("ui.board.close"));
    await fire(find('[data-card="quote"]'), "click");
    expect(typed(".tb-say textarea")).toBe("");
    await press(L("ui.board.close"));
    await fire(find('[data-card="call"]'), "click");
    expect(typed(".tb-say textarea")).toBe(" At noon ");

    answers.saveTeamCardComment = saveTeamCardComment;
    calls.length = 0;
    await settle(() => {
      send(find(".tb-say"), "submit");
      send(find(".tb-say"), "submit");
    });
    expect(asked("saveTeamCardComment")).toStrictEqual([
      {
        card: "call",
        id: undefined,
        team: "sales",
        text: " At noon ",
        was: undefined,
      },
    ]);
    expect(find('[data-comment="new"] p').textContent).toBe(" At noon ");
    expect(typed(".tb-say textarea")).toBe("");
    // Empty, nothing goes.
    await fire(find(".tb-say"), "submit");
    expect(asked("saveTeamCardComment")).toHaveLength(1);
  });

  it("changes only my own words, sent with the ones they replace", async () => {
    board = { ...board, right: "cards" };
    await open("sales");
    await fire(find('[data-card="quote"]'), "click");
    const buttons = (id: string): string[] =>
      [...find(`[data-comment="${id}"]`).querySelectorAll("button")].map(
        (b) => b.textContent
      );
    expect(buttons("hers")).toStrictEqual([]);
    expect(buttons("mine")).toStrictEqual([
      L("ui.teamBoard.edit"),
      L("ui.board.delete"),
    ]);
    await press(L("ui.teamBoard.edit"));
    expect(typed('[data-comment="mine"] textarea')).toBe("The bakery");
    expect(document.activeElement).toBe(find('[data-comment="mine"] textarea'));
    await type(find('[data-comment="mine"] textarea'), "The café");
    // Changed on another of my screens meanwhile: what I had read is what goes.
    talk.quote = talk.quote?.map((c) =>
      c.id === "mine" ? { ...c, text: "The shop" } : c
    );
    await news();
    expect(document.querySelector('[data-comment="mine"] p')).toBeNull();
    const { saveTeamCardComment } = answers;
    answers.saveTeamCardComment = () => {
      throw new Refused("Changed", "changed");
    };
    await fire(find('[data-comment="mine"] form'), "submit");
    expect(said).toStrictEqual(["Changed"]);
    // What it says now is above my words, and it is what they replace next.
    expect(find('[data-comment="mine"] p').textContent).toBe("The shop");
    expect(typed('[data-comment="mine"] textarea')).toBe("The café");
    answers.saveTeamCardComment = saveTeamCardComment;
    await fire(find('[data-comment="mine"] form'), "submit");
    const mine = { card: "quote", id: "mine", team: "sales", text: "The café" };
    expect(asked("saveTeamCardComment")).toStrictEqual([
      { ...mine, was: "The bakery" },
      { ...mine, was: "The shop" },
    ]);
    expect(document.querySelector('[data-comment="mine"] form')).toBeNull();
    expect(document.activeElement).toBe(find(".tb-talk"));
    expect(find('[data-comment="mine"]').textContent).toContain(
      L("ui.teamBoard.edited")
    );
    await press(L("ui.teamBoard.edit"));
    await press(L("ui.board.cancel"));
    expect(find('[data-comment="mine"] p').textContent).toBe("The café");
    expect(asked("saveTeamCardComment")).toHaveLength(2);
  });

  it("keeps my words in sight when the comment I was changing is deleted, to send as a new one", async () => {
    await open("sales");
    await fire(find('[data-card="quote"]'), "click");
    const at = '[data-comment="mine"]';
    await press(L("ui.teamBoard.edit"));
    await type(find(`${at} textarea`), "The bakery on Main Street");
    const field = find(`${at} textarea`);
    // By whoever manages the team.
    talk.quote = talk.quote?.filter((c) => c.id !== "mine");
    await news();
    expect(typed(`${at} textarea`)).toBe("The bakery on Main Street");
    // The very same field: the keyboard is where it was.
    expect(find(`${at} textarea`)).toBe(field);
    expect(find(`${at} [role="alert"]`).textContent).toBe(
      L("ui.teamBoard.commentDeleted")
    );
    // Only on its own card, and there again when it opens.
    await press(L("ui.board.close"));
    await fire(find('[data-card="call"]'), "click");
    expect(document.querySelector(at)).toBeNull();
    await press(L("ui.board.close"));
    await fire(find('[data-card="quote"]'), "click");
    expect(typed(`${at} textarea`)).toBe("The bakery on Main Street");

    const { saveTeamCardComment } = answers;
    answers.saveTeamCardComment = () => {
      throw new Refused("Full", "limit");
    };
    await fire(find(`${at} form`), "submit");
    expect(typed(`${at} textarea`)).toBe("The bakery on Main Street");
    answers.saveTeamCardComment = saveTeamCardComment;
    await fire(find(`${at} form`), "submit");
    expect(asked("saveTeamCardComment").at(-1)).toStrictEqual({
      card: "quote",
      id: undefined,
      team: "sales",
      text: "The bakery on Main Street",
      was: undefined,
    });
    expect(document.querySelector(at)).toBeNull();
    expect(find('[data-comment="new"] p').textContent).toBe(
      "The bakery on Main Street"
    );
  });

  it("finds out as it saves that the comment is gone, and lets go of the words when told", async () => {
    talk = { quote: talk.quote?.slice(1) };
    await open("sales");
    await fire(find('[data-card="quote"]'), "click");
    const at = '[data-comment="mine"]';
    await press(L("ui.teamBoard.edit"));
    await type(find(`${at} textarea`), "The café");
    answers.saveTeamCardComment = () => {
      talk.quote = [];
      throw new Refused("Gone", "not-found");
    };
    await fire(find(`${at} form`), "submit");
    expect(said).toStrictEqual(["Gone"]);
    expect(typed(`${at} textarea`)).toBe("The café");
    expect(find(`${at} [role="alert"]`).textContent).toBe(
      L("ui.teamBoard.commentDeleted")
    );
    await press(L("ui.board.cancel"));
    expect(document.querySelector(at)).toBeNull();
    expect(document.activeElement).toBe(find(".tb-talk"));
  });

  it("sends a comment once also when the card is closed and opened on its way", async () => {
    await open("sales");
    await fire(find('[data-card="call"]'), "click");
    const { saveTeamCardComment } = answers;
    let arrive = noop;
    answers.saveTeamCardComment = async (p) => {
      await new Promise<void>((resolve) => {
        arrive = resolve;
      });
      return await saveTeamCardComment!(p);
    };
    await type(find(".tb-say textarea"), "At noon");
    await fire(find(".tb-say"), "submit");
    await press(L("ui.board.close"));
    await fire(find('[data-card="call"]'), "click");
    // The words are still there, on their way.
    expect(typed(".tb-say textarea")).toBe("At noon");
    await fire(find(".tb-say"), "submit");
    await settle(() => {
      arrive();
    });
    expect(asked("saveTeamCardComment")).toHaveLength(1);
    expect(find('[data-comment="new"] p').textContent).toBe("At noon");
    expect(typed(".tb-say textarea")).toBe("");
  });

  it("lets whoever manages the team delete anyone's words", async () => {
    await open("sales");
    await fire(find('[data-card="quote"]'), "click");
    const hers = find('[data-comment="hers"]').querySelectorAll("button");
    expect([...hers].map((b) => b.textContent)).toStrictEqual([
      L("ui.board.delete"),
    ]);
    await fire(hers[0]!, "click");
    expect(asked("removeTeamCardComment")).toStrictEqual([
      { card: "quote", id: "hers", team: "sales" },
    ]);
    expect(document.querySelector('[data-comment="hers"]')).toBeNull();
    expect(find('[data-comment="mine"]').textContent).toContain("The bakery");
  });

  it("says once that the board isn't mine any more, also when it was a change that found out", async () => {
    await open("sales");
    await fire(find('[data-card="quote"]'), "click");
    await type(find(".tb-say textarea"), "Too late");
    answers.saveTeamCardComment = notYours;
    answers.teamBoard = notYours;
    await fire(find(".tb-say"), "submit");
    expect(said).toStrictEqual(["Not yours"]);
    expect(store.getState().view).toStrictEqual({ kind: "board" });
  });

  it("brings the notes of the card that is open now, also after a change that began on another", async () => {
    await open("sales");
    await fire(find('[data-card="call"]'), "click");
    let refused = noop;
    answers.moveTeamCard = async () => {
      await new Promise((_resolve, reject) => {
        refused = () => {
          reject(new Refused("Gone", "not-found"));
        };
      });
    };
    await pick(find(".bd-form select"), "doing");
    await press(L("ui.board.close"));
    await fire(find('[data-card="quote"]'), "click");
    // Not read yet: nothing can be written over what isn't known.
    expect(find(".title-in").hasAttribute("readOnly")).toBeTruthy();
    expect(document.querySelector(".tb-talk")).toBeNull();
    await settle(refused);
    expect(find(".title-in").hasAttribute("readOnly")).toBeFalsy();
    expect(typed(".bd-side textarea")).toBe("By email");
  });

  it("offers to try again on a card whose notes could not be read", async () => {
    await open("sales");
    const { teamBoard } = answers;
    answers.teamBoard = () => {
      throw new Error("offline");
    };
    await fire(find('[data-card="quote"]'), "click");
    expect(find(".bd-side [role='alert']").textContent).toContain(
      L("ui.peopleRoles.couldntLoad")
    );
    answers.teamBoard = teamBoard;
    await fire(find(".bd-side [role='alert'] button"), "click");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(typed(".bd-side textarea")).toBe("By email");
  });

  it("closes a card someone else took away, and says so", async () => {
    await open("sales");
    await fire(find('[data-card="call"]'), "click");
    board = { ...board, cards: board.cards.filter((c) => c.id !== "call") };
    await news();
    expect(document.querySelector(".bd-side")).toBeNull();
    expect(said).toStrictEqual([L("shared.teamBoard.cardGone")]);
  });

  it("sends every column in its order, renames only what was retyped, and keeps one with cards", async () => {
    await open("sales");
    await press(L("ui.teamBoard.columns"));
    const names = (): Element[] => [
      ...document.querySelectorAll(".tb-edit li input"),
    ];
    expect(
      [...document.querySelectorAll("li button:last-child")].map((b) =>
        b.hasAttribute("disabled")
      )
    ).toStrictEqual([true, true, false]);
    await press(L("ui.teamBoard.addColumn"));
    await type(names()[3]!, "Waiting");
    await type(names()[1]!, "In hand");
    await press(L("ui.teamBoard.moveUp", { name: "Waiting" }));
    const { setTeamColumns } = answers;
    answers.setTeamColumns = () => {
      throw new Refused("Changed", "changed");
    };
    await fire(find(".tb-edit"), "submit");
    expect(find('.tb-edit [role="alert"]').textContent).toBe("Changed");
    answers.setTeamColumns = setTeamColumns;
    await fire(find(".tb-edit"), "submit");
    expect(asked("setTeamColumns").at(-1)).toStrictEqual({
      columns: [
        { id: "todo", name: undefined },
        { id: "doing", name: "In hand" },
        { id: undefined, name: "Waiting" },
        { id: "done", name: undefined },
      ],
      team: "sales",
      was: start().columns,
    });
    expect(document.querySelector(".tb-edit")).toBeNull();
  });

  it("offers the columns only to who may change them", async () => {
    board = { ...board, right: "cards" };
    await open("sales");
    expect(find(".bd-tools").textContent).not.toContain(
      L("ui.teamBoard.columns")
    );
  });
});

const ids = (b: TeamBoard, to: string): string[] =>
  b.cards.filter((c) => c.columnId === to).map((c) => c.id);

describe("what the page works out by itself", () => {
  it("moves a card above another or to the end, and leaves the rest in order", () => {
    expect(
      ids(withMoved(start(), "sign", "todo", "call"), "todo")
    ).toStrictEqual(["quote", "sign", "call"]);
    expect(ids(withMoved(start(), "quote", "todo"), "todo")).toStrictEqual([
      "call",
      "quote",
    ]);
    // The card it was to go above is no longer in that column.
    expect(
      ids(withMoved(start(), "quote", "doing", "call"), "doing")
    ).toStrictEqual(["sign", "quote"]);
    expect(withMoved(start(), "nobody", "todo")).toStrictEqual(start());
  });

  it("keeps a day on its day, and calls it late only once it is over", () => {
    const at = middayOf("2027-02-28") ?? 0;
    expect(dayOf(at)).toBe("2027-02-28");
    expect(middayOf("")).toBeNull();
    expect(dayOf(undefined)).toBe("");
    expect(isLate(at, new Date(2027, 1, 28, 23, 59).getTime())).toBeFalsy();
    expect(isLate(at, new Date(2027, 2, 1, 0, 1).getTime())).toBeTruthy();
  });
});
