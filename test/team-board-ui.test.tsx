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
import type { TeamBoard, TeamCard } from "../src/shared/team-board";

const noop = (): void => {};
const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(document, { oninput: null });
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } });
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
  "saveTask",
  "saveTeamCard",
  "setTeamColumns",
  "tasks",
  "teamBoard",
  "teamBoards",
];
const PEOPLE = [
  { about: "", id: "me", name: "Ana Prado", role: "member" as const },
  { about: "", id: "bia", name: "Bia Lopes", role: "member" as const },
];

const card = (id: string, columnId: string, title: string): TeamCard => ({
  columnId,
  createdAt: 1,
  createdBy: "bia",
  id,
  title,
});
const start = (): TeamBoard => ({
  cards: [
    { ...card("quote", "todo", "Send the quote"), notes: "By email" },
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
// The server's board now.
let board = start();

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
    Reflect.set(window.HTMLInputElement.prototype, "value", value, el);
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
    answers = {
      moveTeamCard: ({ before, column: to, id }) => {
        board = withMoved(board, id, to, before);
      },
      removeTeamCard: ({ id }) => {
        board = { ...board, cards: board.cards.filter((c) => c.id !== id) };
      },
      saveTeamCard: ({ card: { id, ...changes } }) => {
        if (id === undefined) {
          const made = card("new", "todo", changes.title ?? "");
          board = { ...board, cards: [made, ...board.cards] };
          return made;
        }
        board = withChanges(board, id, changes);
        return board.cards.find((c) => c.id === id)!;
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
      teamBoard: () => structuredClone(board),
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
    board = withChanges(board, "quote", {
      notes: "By post",
      title: "Send it now",
    });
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
