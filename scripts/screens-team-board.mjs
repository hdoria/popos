// A team's board on PostgreSQL (docs/postgres-team-board.md): the columns and
// their cards, a card open at the side with what was said on it, one dragged
// with the mouse, the window that edits the columns, someone who may not change
// them, and a phone. The fake server keeps the board and applies each change, so
// what is on the screen is what it answered. Made-up people.
import assert from "node:assert/strict";

import {
  measure,
  settle,
  shot,
  until,
  withApp,
  writeFrames,
} from "./screens/lib.mjs";

/** @typedef {Parameters<typeof settle>[0]} Page */
/** @typedef {import("./screens/lib.mjs").ScreenMeasurement} Measured */
/** @typedef {import("../src/shared/team-board").TeamBoard} TeamBoard */
/** @typedef {import("../src/shared/team-board").TeamBoardRight} Right */
/** @typedef {import("../src/shared/team-board").TeamBoardCard} TeamCard */
/** @typedef {import("../src/shared/team-board").TeamCardComment} Comment */
/** @typedef {(event: { id: string; type: string }) => void} Tell */
/** @typedef {{ before?: string; column: string; id: string }} Move */
/** @typedef {{ language: string; theme: string }} Prefs */
/** @typedef {(page: Page, board: TeamBoard) => Promise<void>} Capture */

export const size = "1280x900";

const DAY = 86_400_000;
const PEOPLE = [
  { about: "", id: "reader", name: "Sam Fictício", role: "owner" },
  { about: "", id: "ana", name: "Ana Fictícia", role: "member" },
  { about: "", id: "bruno", name: "Bruno Fictício", role: "member" },
  {
    about: "",
    id: "maria",
    name: "Maria Antonieta Fictícia de Albuquerque Cavalcanti",
    role: "member",
  },
];

/** @type {(days: number) => number} */
const midday = (days) => {
  const day = new Date(Date.now() + days * DAY);
  day.setHours(12, 0, 0, 0);
  return day.getTime();
};

/** @type {(id: string, columnId: string, title: string, more?: Partial<TeamCard>) => TeamCard} */
const card = (id, columnId, title, more = {}) => ({
  columnId,
  createdAt: 0,
  createdBy: "ana",
  id,
  title,
  ...more,
});

/** @type {(right: Right) => TeamBoard} */
const boardFor = (right) => ({
  cards: [
    card("quote", "todo", "Enviar a proposta revisada para a padaria", {
      comments: 3,
      dueAt: midday(4),
      personId: "ana",
    }),
    card("visit", "todo", "Marcar a visita ao depósito"),
    card("late", "doing", "Conferir o contrato de aluguel", {
      dueAt: midday(-3),
      personId: "maria",
    }),
    card("stock", "doing", "Contar o estoque", { personId: "bruno" }),
    card("sign", "waiting", "Assinatura do fornecedor", { dueAt: midday(1) }),
    card("site", "done", "Trocar as fotos do site", {
      dueAt: midday(-9),
      personId: "bruno",
    }),
  ],
  columns: [
    { id: "todo", starting: "todo" },
    { id: "doing", starting: "doing" },
    { id: "waiting", name: "Esperando resposta" },
    { id: "done", starting: "done" },
  ],
  id: "sales",
  name: "Vendas",
  people: PEOPLE.map(({ id }) => id),
  right,
});

/** @type {(tell: Tell) => void} */
const news = (tell) => {
  tell({ id: "sales", type: "team_board" });
};

/** @type {(id: string, personId: string, minutes: number, text: string, more?: Partial<Comment>) => Comment} */
const comment = (id, personId, minutes, text, more = {}) => ({
  createdAt: Date.now() - minutes * 60_000,
  id,
  personId,
  text,
  ...more,
});

/** @type {() => Comment[]} */
const talk = () => [
  comment(
    "ask",
    "maria",
    64 * 60,
    "A padaria pediu o preço por quilo.\nDá pra mandar as duas contas?"
  ),
  comment("answer", "reader", 90, "Dá. Vou pôr uma embaixo da outra.", {
    editedAt: Date.now(),
  }),
  comment("last", "bruno", 5, "Já deixei a tabela na pasta de Vendas."),
];

// On the card, in the app that is open now.
/** @type {Comment[]} */
let said = [];

/** @type {(board: TeamBoard) => Parameters<typeof withApp>[0]["calls"]} */
const serverOf = (board) => {
  said = talk();
  return {
    /** @type {(asked: Move, tell: Tell) => void} */
    moveTeamCard: ({ before, column, id }, tell) => {
      const cards = board.cards.filter((c) => c.id !== id);
      const at = cards.findIndex((c) => c.id === before);
      const moved = board.cards.filter((c) => c.id === id);
      cards.splice(
        at === -1 ? cards.length : at,
        0,
        ...moved.map((c) => ({ ...c, columnId: column }))
      );
      board.cards = cards;
      news(tell);
    },
    removeTask: () => null,
    removeTeamCard: () => null,
    removeTeamCardComment: () => null,
    saveTask: () => null,
    /** @type {(asked: { card: { title: string } }, tell: Tell) => TeamCard} */
    saveTeamCard: ({ card: { title } }, tell) => {
      const added = card("new", "todo", title);
      board.cards = [added, ...board.cards];
      news(tell);
      return added;
    },
    /** @type {(asked: { card: string; text: string }, tell: Tell) => Comment} */
    saveTeamCardComment: ({ card: on, text }, tell) => {
      const added = comment("new", "reader", 0, text);
      said.push(added);
      board.cards = board.cards.map((c) =>
        c.id === on ? { ...c, comments: said.length } : c
      );
      news(tell);
      return added;
    },
    setTeamColumns: () => board.columns,
    tasks: () => [],
    // Everything said is on one card, and the notes too.
    /** @type {(asked: { card?: string }) => TeamBoard} */
    teamBoard: ({ card: id }) =>
      id === "quote"
        ? {
            ...board,
            open: {
              comments: said,
              id,
              notes: "Usar a tabela nova de preços e mandar por e-mail.",
            },
          }
        : board,
    teamBoards: () => [
      { id: "ops", name: "Operações" },
      { id: "sales", name: "Vendas" },
    ],
  };
};

/** @type {(right: Right, prefs: Prefs, capture: Capture) => Promise<void>} */
const open = async (right, prefs, capture) => {
  const board = boardFor(right);
  const geral = {
    id: "geral",
    kind: "channel",
    members: [],
    name: "geral",
    threads: false,
  };
  const world = {
    calls: serverOf(board),
    channels: [],
    opening: { conversations: [geral], people: PEOPLE },
    prefs,
  };
  await withApp(world, async (page) => {
    const name = prefs.language === "en" ? "Board" : "Quadro";
    await page.getByRole("button", { exact: true, name }).first().click();
    await until(page, ".tb-pick");
    await page.locator(".tb-pick").selectOption("sales");
    await until(page, ".tb-column");
    await capture(page, board);
  });
};

/** @type {Measured[]} */
const rows = [];

/** @type {(page: Page, name: string, selector: string) => Promise<void>} */
const frame = async (page, name, selector) => {
  await settle(page, 350);
  const file = await shot(page, name);
  const [row] = await measure(page, selector, ["color", "overflow"]);
  assert.ok(row !== undefined, `${name}: ${selector}`);
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth
  );
  assert.ok(sideways <= 1, `${name} runs sideways`);
  rows.push({ ...row, frame: file });
};

// One of mine being changed, then a new one, at the foot of the open card.
/** @type {(page: Page, theme: string) => Promise<void>} */
const comments = async (page, theme) => {
  const mine = page.locator('[data-comment="answer"]');
  await mine.getByRole("button", { exact: true, name: "Editar" }).click();
  await until(page, '[data-comment="answer"] textarea');
  await frame(page, `comment-changed-${theme}`, ".tb-talk");
  await mine.getByRole("button", { exact: true, name: "Cancelar" }).click();

  const field = page.getByLabel("Escreva um comentário");
  await field.fill("Mandei as duas contas agora.");
  await field.press("Control+Enter");
  await until(page, '[data-comment="new"]');
  assert.equal(await field.inputValue(), "");
  const count = page.locator('[data-card="quote"] .tb-count');
  assert.equal(await count.textContent(), "4");
  await field.scrollIntoViewIfNeeded();
  await frame(page, `comments-${theme}`, ".tb-talk");
};

/** @type {(theme: string) => Promise<void>} */
const inTheme = async (theme) => {
  await open("columns", { language: "pt", theme }, async (page) => {
    await frame(page, `board-${theme}`, ".tb-columns");
    await page.locator('[data-card="quote"]').click();
    await until(page, '[data-comment="last"]');
    await frame(page, `card-${theme}`, ".bd-side");
    await comments(page, theme);
    await page.keyboard.press("Escape");
    await page.locator(".bd-side").waitFor({ state: "detached" });
  });
};

/** @type {Capture} */
const changes = async (page, board) => {
  // With the mouse, above a card of another column.
  const target = page.locator('[data-card="stock"]');
  await page
    .locator('[data-card="visit"]')
    .dragTo(target, { targetPosition: { x: 40, y: 4 } });
  await settle(page, 200);
  assert.deepEqual(
    await page
      .getByRole("region", { exact: true, name: "Fazendo" })
      .locator(".bd-c-title")
      .allTextContents(),
    [
      "Conferir o contrato de aluguel",
      "Marcar a visita ao depósito",
      "Contar o estoque",
    ]
  );
  const visit = board.cards.find((c) => c.id === "visit");
  assert.equal(visit?.columnId, "doing");
  await frame(page, "dragged", ".tb-columns");

  await page.getByLabel("Nova tarefa").fill("Ligar para a gráfica");
  await page.keyboard.press("Enter");
  await until(page, '[data-card="new"]');

  await page.getByRole("button", { exact: true, name: "Colunas" }).click();
  await until(page, ".tb-edit");
  await page.getByRole("button", { name: "Nova coluna" }).click();
  await frame(page, "columns", ".tb-edit");
};

// Someone deletes the comment I am changing: the page hears of it when it reads
// the card again.
/** @type {Capture} */
const deleted = async (page) => {
  const quote = page.locator('[data-card="quote"]');
  const mine = page.locator('[data-comment="answer"]');
  await quote.click();
  await mine.getByRole("button", { exact: true, name: "Editar" }).click();
  await mine.locator("textarea").fill("Dá. Mando as duas contas até sexta.");
  said = said.filter(({ id }) => id !== "answer");
  await page.getByRole("button", { exact: true, name: "Fechar" }).click();
  await quote.click();
  await until(page, '[data-comment="answer"] [role="alert"]');
  await frame(page, "comment-deleted", ".tb-talk");
  await page.setViewportSize({ height: 844, width: 390 });
  await mine.locator("textarea").scrollIntoViewIfNeeded();
  await frame(page, "phone-comment-deleted", ".tb-talk");
};

/** @type {Capture} */
const member = async (page) => {
  const columns = page.getByRole("button", { exact: true, name: "Columns" });
  assert.equal(await columns.count(), 0);
  await frame(page, "member-en", ".tb-columns");
};

/** @type {Capture} */
const phone = async (page) => {
  await page.setViewportSize({ height: 844, width: 390 });
  await frame(page, "phone-board", ".tb-columns");
  await page.locator('[data-card="quote"]').click();
  await until(page, '[data-comment="last"]');
  await frame(page, "phone-card", ".bd-side");
  await page.getByLabel("Escreva um comentário").scrollIntoViewIfNeeded();
  await frame(page, "phone-comments", ".tb-talk");
};

// Whatever the window, a column scrolls down to its last card.
/** @type {(page: Page, width: number, height: number) => Promise<void>} */
const reachesLast = async (page, width, height) => {
  await page.setViewportSize({ height, width });
  await settle(page, 200);
  const column = page.locator(".tb-column .bd-col").first();
  await column.evaluate((e) => {
    e.scrollTop = 0;
  });
  await column.hover({ position: { x: 20, y: 20 } });
  await page.mouse.wheel(0, 9000);
  await settle(page, 200);
  const seen = await page.locator('[data-card="many-29"]').evaluate((e) => {
    const { bottom, top } = e.getBoundingClientRect();
    return top >= 0 && bottom <= window.innerHeight;
  });
  assert.ok(seen, `the last card can't be reached at ${width}x${height}`);
  await frame(page, `crowded-${width}`, ".tb-columns");
};

// A sideways swipe over the cards moves the board, not only one over the titles.
/** @type {(page: Page) => Promise<void>} */
const swipesAside = async (page) => {
  await page.setViewportSize({ height: 553, width: 375 });
  await settle(page, 200);
  const from = await page.locator(".bd-wrap").evaluate((e) => e.scrollLeft);
  await page.locator('[data-card="many-2"]').hover();
  await page.mouse.wheel(300, 0);
  await settle(page, 200);
  const to = await page.locator(".bd-wrap").evaluate((e) => e.scrollLeft);
  assert.ok(to > from + 100, "a swipe over the cards doesn't move the board");
};

/** @type {Capture} */
const crowded = async (page, board) => {
  const many = Array.from({ length: 30 }, (_, n) =>
    card(`many-${n}`, "todo", `Tarefa ${n + 1}`)
  );
  board.cards = [...many, ...board.cards.filter((c) => c.columnId !== "todo")];
  // The board is read again when it opens again.
  await page.locator(".tb-pick").selectOption("ops");
  await page.locator(".tb-pick").selectOption("sales");
  await until(page, '[data-card="many-29"]');
  await swipesAside(page);
  await reachesLast(page, 1280, 900);
  await reachesLast(page, 375, 553);
  await reachesLast(page, 320, 568);
  await reachesLast(page, 844, 390);
};

/** @type {(run: { out: string }) => Promise<void>} */
const story = async ({ out }) => {
  await inTheme("light");
  await inTheme("dark");
  await open("columns", { language: "pt", theme: "light" }, changes);
  await open("columns", { language: "pt", theme: "light" }, deleted);
  await open("cards", { language: "en", theme: "light" }, member);
  await open("columns", { language: "pt", theme: "light" }, phone);
  await open("columns", { language: "pt", theme: "light" }, crowded);
  writeFrames(out, rows);
};

export default story;
