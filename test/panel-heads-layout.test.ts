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

const CARD = `<div class="bd-scrim"></div><aside class="bd-side"><div class="bd-side-body"><div class="bd-side-top">
  <span class="bd-pill todo" data-see="team">NAME</span><span class="bd-grow"></span><button class="bd-icon-btn" data-see="close">x</button>
</div></div></aside>`;

const board = (name: string, card = ""): string =>
  page(`<div class="bd flat"><div class="bd-top"><header class="bd-head">
    <div><h1 data-see="title">${name}</h1><div class="bd-date">3 people</div></div><div class="bd-grow"></div>
    <div class="bd-tools"><select class="tb-pick"><option>${name}</option></select><button class="bd-btn soft">Columns</button></div>
  </header></div><div class="bd-wrap"></div>${card.replace("NAME", name)}</div>`);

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
  page(`<div class="split"><section class="conversation"><div class="tool-proposals"><div class="tool-proposals__item">
    <div class="approval approval--approved" data-see="card"><div class="approval__head"><span class="approval__badge" data-see="badge">Done</span></div></div>
    <button class="icon-btn icon-btn--sm tool-proposals__close" data-see="close">${ICON}</button>
  </div></div><div class="approval" data-see="other"></div></section></div>`);

interface Seen {
  bottom: number;
  left: number;
  right: number;
  /** How much of its own words shows, from 0 to 1. */
  shown: number;
  top: number;
}

// Where each part that a test asks for is. A hidden one takes no room, at the window's corner.
const look = async (
  width: number,
  html: string
): Promise<(what: string) => Seen> => {
  const view = await browser?.newPage({ viewport: { height: 700, width } });
  if (!view) {
    throw new Error("no browser");
  }
  await view.setContent(html);
  const found = await view.locator("[data-see]").evaluateAll((all) =>
    all.map((element): [string, Seen] => {
      const { bottom, left, right, top } = element.getBoundingClientRect();
      const shown = element.clientWidth / (element.scrollWidth || 1);
      const what = element.dataset.see ?? "";
      return [what, { bottom, left, right, shown, top }];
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
});
