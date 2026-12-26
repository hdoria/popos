// What stands at the head of a board, of its open card, of a file's panel and of a decided proposal needs a browser:
// the stylesheets alone say whether something is over it, or whether a phone leaves any room for it.
import { existsSync, readFileSync } from "node:fs";

import { chromium } from "playwright";
import type { Browser } from "playwright";
import { afterAll, describe, expect, it, vi } from "vitest";

const css = [
  "styles",
  "skins",
  "desktop",
  "rail",
  "docs",
  "leve",
  "completo",
  "postgres-agents",
  "team-board",
]
  .map((name) =>
    readFileSync(
      new URL(`../src/renderer/src/${name}.css`, import.meta.url),
      "utf-8"
    )
  )
  .join("\n");

// Playwright's own Chromium, or the Chrome that a CI runner has. With neither, there is nothing to measure.
const launch = async (): Promise<Browser | undefined> => {
  const own = existsSync(chromium.executablePath());
  try {
    return await chromium.launch(own ? {} : { channel: "chrome" });
  } catch {
    return undefined;
  }
};
const browser = await launch();
vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });

afterAll(async () => {
  await browser?.close();
});

const SHORT = "Vendas";
// As long as a team's name may be, and with a word that no line of a phone holds.
const LONG = `Atendimento ${"relacionamento".repeat(3)} geral`;
const ICON = '<svg width="14" height="14"></svg>';

// Every letter as wide as the next, so that the fonts of the machine decide nothing.
const page = (main: string): string => `
  <!doctype html><html><style>${css}
  * { font-family: monospace !important; animation: none !important }</style>
  <div class="app"><button class="mobile-nav" data-see="menu"></button><aside class="sidebar"></aside><main class="main">${main}</main></div>`;

const opened = (head: string): string =>
  `<div class="bd-scrim"></div><aside class="bd-side" data-see="card"><div class="bd-side-body"><div class="bd-side-top">
    ${head}<button class="bd-icon-btn" data-see="close">x</button>
  </div></div></aside>`;
const CARD = opened(
  '<span class="bd-pill todo" data-see="team">NAME</span><span class="bd-grow"></span>'
);

// A card of the board of requests: who does it, and the state with the longest words.
const taken = (faces: string, name: string, role: string): string =>
  opened(`${faces}<div data-see="who"><b data-see="name">${name}</b><small>${role}</small></div>
    <span class="bd-grow"></span><span class="bd-pill you" data-see="state">Precisa de você</span>`);
const face = (size: number): string =>
  `<span class="avatar" style="width: ${size}px; height: ${size}px"></span>`;
const FACE = `<span class="bd-av">${face(44)}</span>`;
const crew = (size: number): string =>
  `<span class="bd-crew big">${`<span class="bd-crew-face">${face(30)}</span>`.repeat(size)}</span>`;
const TAKEN: [string, string][] = [
  ["a short name", taken(FACE, "Lia", "Vendas")],
  [
    "a long name",
    taken(FACE, "Ana Relacionamento", "Relacionamento com fornecedores"),
  ],
  ["a name of one long word", taken(FACE, "relacionamento".repeat(4), "")],
  [
    "nobody",
    taken('<span class="bd-none md"></span>', "Sem agente", "Escolha quem faz"),
  ],
  [
    "three long names",
    taken(crew(3), "Ana Relacionamento, Bia Financeiro e Caio", "1 de 2"),
  ],
];

const board = (name: string, card = ""): string =>
  page(`<div class="bd flat"><div class="bd-top"><header class="bd-head">
    <div><h1 data-see="title">${name}</h1><div class="bd-date">3 people</div></div><div class="bd-grow"></div>
    <div class="bd-tools"><select class="tb-pick"><option>${name}</option></select><button class="bd-btn soft">Columns</button></div>
  </header></div><div class="bd-wrap"></div>${card.replace("NAME", name)}</div>`);

// On a Mac, the window's own buttons come before the menu's: 90px on the screen, whatever the zoom (Workspaces.tsx).
// The narrowest window there, 900px, is where they take the most of a page zoomed in to this width.
const inWindow = (where: string, width: number, html: string): string =>
  where === "a browser"
    ? html
    : html.replace(
        "<html>",
        `<html data-os="mac" style="--buttons-w: ${(90 * width) / 900}px">`
      );

const action = (what: string, text: string): string =>
  `<button class="btn btn--sm" data-see="${what}">${ICON} ${text}</button>`;
const KEEP = action("keep", "Guardar em Documentos");
const DOWNLOAD = action("download", "Baixar");
const SMALL = `<button class="icon-btn">${ICON}</button>`;

const file = (name: string, actions: string): string =>
  page(`<div class="split"><section class="conversation"></section><aside class="side-panel side-panel--artifact">
    <header class="side-panel__head">${ICON}<strong class="side-panel__title" data-see="name">${name}</strong><span class="grow"></span>
    ${actions}${SMALL}<button class="icon-btn" data-see="close">${ICON}</button></header></aside></div>`);

const proposal =
  page(`<div class="split"><section class="conversation"><div class="tool-proposals tool-proposals--stack"><div class="tool-proposals__item">
    <div class="approval approval--approved" data-see="card"><div class="approval__head"><span class="approval__badge" data-see="badge">Done</span></div></div>
    <button class="icon-btn icon-btn--sm tool-proposals__close" data-see="close">${ICON}</button>
  </div></div><div class="approval" data-see="other"></div></section></div>`);

// One they decided over one that waits, both with more words than their boxes hold, and the field under them.
const words = (what: string): string =>
  `<p class="approval__why approval__notes" data-see="${what}">${"uma linha\n".repeat(40)}</p>`;
const stack =
  page(`<div class="split"><section class="conversation"><div class="messages"></div>
  <div class="tool-proposals tool-proposals--stack" data-see="stack">
    <div class="tool-proposals__item tool-proposals__item--told"><div class="approval approval--approved">
      <h3 class="approval__title">Página</h3>${words("told")}</div></div>
    <div class="tool-proposals__item"><div class="approval approval--pending">
      <h3 class="approval__title" data-see="next">Página</h3>${words("waiting")}
      <div class="approval__actions"><button class="btn btn--primary" data-see="approve">Aprovar</button></div></div></div>
  </div>
  <div class="composer-wrap" data-see="field"><div class="composer" style="height: 90px"></div></div></section></div>`);

interface Seen {
  bottom: number;
  /** Whether some of its lines are left out. */
  cut: boolean;
  left: number;
  right: number;
  /** How much of its own words shows, from 0 to 1. */
  shown: number;
  top: number;
}

// Where each part that a test asks for is. A hidden one takes no room, at the window's corner. `down`: the part whose
// place is scrolled to its end before, with the wheel over it.
const look = async (
  width: number,
  html: string,
  down?: string
): Promise<(what: string) => Seen> => {
  const view = await browser?.newPage({ viewport: { height: 700, width } });
  if (!view) {
    throw new Error("no browser");
  }
  await view.setContent(html);
  if (down !== undefined) {
    await view.locator(`[data-see="${down}"]`).hover();
    await view.mouse.wheel(0, 2000);
    await view.waitForFunction(
      () =>
        [...document.querySelectorAll("[data-see]")].some(
          (e) =>
            e.scrollTop > 0 &&
            e.scrollTop + e.clientHeight >= e.scrollHeight - 1
        ),
      undefined,
      { timeout: 5000 }
    );
  }
  const found = await view.locator("[data-see]").evaluateAll((all) =>
    all.map((element): [string, Seen] => {
      const { bottom, left, right, top } = element.getBoundingClientRect();
      const shown = element.clientWidth / (element.scrollWidth || 1);
      const hides = getComputedStyle(element).overflow === "hidden";
      // Letters may stand a little out of their line.
      const cut = hides && element.scrollHeight > element.clientHeight + 4;
      const what = element.dataset.see ?? "";
      return [what, { bottom, cut, left, right, shown, top }];
    })
  );
  await view.close();
  const seen = new Map(found);
  return (what) => {
    const one = seen.get(what);
    if (!one) {
      throw new Error(`nothing to see as ${what}`);
    }
    return one;
  };
};

const widthOf = ({ left, right }: Seen): number => right - left;
const apart = (a: Seen, b: Seen): boolean =>
  a.right <= b.left ||
  b.right <= a.left ||
  a.bottom <= b.top ||
  b.bottom <= a.top;

const PHONES = [390, 320];
const BOARDS = PHONES.flatMap((width): [number, string][] => [
  [width, SHORT],
  [width, LONG],
]);

describe.skipIf(!browser)("a board on a phone", () => {
  it.each(BOARDS)("at %i, shows the whole name of %s", async (width, name) => {
    const at = await look(width, board(name));
    expect(at("menu").right).toBeGreaterThan(0);
    expect(apart(at("title"), at("menu"))).toBeTruthy();
    expect(at("title").shown).toBe(1);
    expect(at("title").right).toBeLessThanOrEqual(width);
  });

  it.each(BOARDS)(
    "at %i, says whose card is open, and closes it, for %s",
    async (width, name) => {
      const at = await look(width, board(name, CARD));
      expect(apart(at("team"), at("menu"))).toBeTruthy();
      expect(apart(at("team"), at("close"))).toBeTruthy();
      expect(at("close").right).toBeLessThanOrEqual(width);
    }
  );
});

describe.skipIf(!browser)("an open card of the board of requests", () => {
  const names = Array.from({ length: 10 }, () => "Ana Relacionamento");
  // So many faces fit only where they may take a second line.
  const many = taken(crew(10), names.join(", "), "1 de 9");
  const cases = [320, 360, 390, 500, 1280].flatMap((width) =>
    [...TAKEN, ...(width > 500 ? [] : [["ten names", many] as const])].map(
      ([who, html]): [number, string, string] => [width, who, html]
    )
  );

  it.each(cases)("at %i, closes, with %s", async (width, _who, html) => {
    const at = await look(width, board(SHORT, html));
    // In its corner, as far from the edge as the panel's own padding.
    expect(at("card").right - at("close").right).toBeCloseTo(24, 0);
    expect(widthOf(at("close"))).toBe(34);
    expect(at("state").right).toBeLessThan(at("card").right);
    expect(widthOf(at("who"))).toBeGreaterThan(24);
    // Two lines, however many names there are.
    expect(at("name").bottom - at("name").top).toBeLessThan(50);
    for (const [one, other] of [
      ["who", "close"],
      ["who", "state"],
      ["state", "close"],
    ] as const) {
      expect(apart(at(one), at(other))).toBeTruthy();
    }
  });

  it.each([...PHONES, 1280])("at %i, says who does it", async (width) => {
    const html = taken(FACE, "Ana Relacionamento", "Relacionamento");
    const at = await look(width, board(SHORT, html));
    expect(at("name").cut).toBeFalsy();
  });

  it.each(PHONES)("at %i, cuts a name of too many lines", async (width) => {
    const at = await look(width, board(SHORT, many));
    expect(at("name").cut).toBeTruthy();
  });
});

describe.skipIf(!browser)("the menu button of a board", () => {
  // Whether it has room beside an open card.
  const windows: [number, string, boolean][] = [
    [540, "a browser", false],
    [541, "a browser", true],
    [520, "a Mac's window", false],
    [541, "a Mac's window", false],
    [560, "a Mac's window", false],
    [590, "a Mac's window", false],
    [591, "a Mac's window", true],
    [760, "a Mac's window", true],
  ];

  it.each(windows)("at %i, in %s, is off the title", async (width, where) => {
    const at = await look(width, inWindow(where, width, board(SHORT)));
    expect(widthOf(at("menu"))).toBe(36);
    expect(apart(at("title"), at("menu"))).toBeTruthy();
  });

  it.each(windows)(
    "at %i, in %s, is off an open card, beside it: %s",
    async (width, where, beside) => {
      const at = await look(width, inWindow(where, width, board(SHORT, CARD)));
      expect(apart(at("card"), at("menu"))).toBeTruthy();
      expect(widthOf(at("menu"))).toBe(beside ? 36 : 0);
    }
  );
});

describe.skipIf(!browser)("a file's panel on a phone", () => {
  it.each(PHONES)("at %i, shows the name beside its buttons", async (width) => {
    const at = await look(width, file("contrato.pdf", KEEP + DOWNLOAD));
    expect(at("name").shown).toBe(1);
    expect(at("name").right).toBeLessThanOrEqual(at("keep").left);
  });

  it.each(PHONES)("at %i, cuts a long name, not a button", async (width) => {
    const name = `${"contrato-".repeat(12)}.pdf`;
    const at = await look(width, file(name, KEEP + DOWNLOAD));
    expect(widthOf(at("name"))).toBeGreaterThan(width / 3);
    expect(at("name").right).toBeLessThanOrEqual(at("keep").left);
    expect(at("keep").right).toBeLessThanOrEqual(at("download").left);
    expect(at("close").right).toBeLessThanOrEqual(width);
  });

  // Markdown already kept once has the most buttons.
  it.each(PHONES)("at %i, keeps every button on the screen", async (width) => {
    const actions =
      action("open", "Abrir em Documentos") + KEEP + DOWNLOAD + SMALL + SMALL;
    const at = await look(width, file("plano-de-vendas.md", actions));
    expect(widthOf(at("name"))).toBeGreaterThan(30);
    expect(at("close").right).toBeLessThanOrEqual(width);
  });
});

describe.skipIf(!browser)("a decided proposal", () => {
  it("is as wide as any other card of the conversation", async () => {
    const at = await look(1280, proposal);
    expect(widthOf(at("card"))).toBe(widthOf(at("other")));
  });

  it.each([1280, ...PHONES])(
    "at %i, has its close button in the corner of the card",
    async (width) => {
      const at = await look(width, proposal);
      const right = at("card").right - at("close").right;
      const top = at("close").top - at("card").top;
      expect(Math.min(right, top)).toBeGreaterThan(0);
      expect(Math.max(right, top)).toBeLessThan(16);
      expect(apart(at("badge"), at("close"))).toBeTruthy();
    }
  );

  it.each([1280, ...PHONES])(
    "at %i, leaves the one that waits and the field in sight",
    async (width) => {
      const at = await look(width, stack);
      // As high as the window that look opens.
      expect(at("field").bottom).toBeLessThanOrEqual(700);
      expect(at("stack").bottom).toBeLessThanOrEqual(at("field").top);
      expect(at("next").bottom).toBeLessThan(at("stack").bottom);
      // Its words were read before it was decided. The other's still are to be.
      expect(at("told").bottom - at("told").top).toBeLessThan(80);
      expect(at("waiting").bottom - at("waiting").top).toBe(260);
    }
  );

  it.each(PHONES)(
    "at %i, scrolls to the button of the one that waits",
    async (width) => {
      const at = await look(width, stack, "next");
      expect(at("approve").top).toBeGreaterThan(at("stack").top);
      expect(at("approve").bottom).toBeLessThanOrEqual(at("stack").bottom);
    }
  );
});
