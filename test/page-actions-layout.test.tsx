// What a page has at its top, its buttons and a note beside them, needs a browser to be placed. On a phone it took the
// width it asked for, and in a hub what didn't fit went past the left edge, where no scrolling reaches.
import { existsSync, readFileSync } from "node:fs";

import { parseHTML } from "linkedom";
import { chromium } from "playwright";
import type { Browser, Page as View } from "playwright";
import { act } from "react";
import type { ReactNode } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import { L, setLang } from "../src/shared/lang";
import type { Lang } from "../src/shared/lang";
import type { Method, Params, Result } from "../src/shared/rpc";
import type { Agent, Settings, Skill } from "../src/shared/types";

// Where the app's pages are drawn, to be measured in the browser as they come out.
const dom = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
class Watcher {
  disconnect = vi.fn<() => void>();
  observe = vi.fn<() => void>();
}
Object.assign(globalThis, {
  HTMLElement: dom.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: dom.Node,
  ResizeObserver: Watcher,
  cancelAnimationFrame: vi.fn<() => void>(),
  document: dom.document,
  matchMedia: () => ({ matches: false }),
  requestAnimationFrame: vi.fn<() => number>(),
  window: dom.window,
});
Object.assign(dom.window, { tucano: {} });
vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: () => ({
    destroy: vi.fn<() => void>(),
    update: vi.fn<() => void>(),
  }),
}));

// The wiki of a team whose repository is read-only: nothing has more at its top. The server never answers the rest.
const ANSWERS: { [M in Method]?: Result<M> } = {
  wiki: {
    dir: "",
    findings: 0,
    git: { readOnly: true, state: "ok" },
    graph: { edges: [], nodes: [] },
    kinds: [],
    log: [],
    pages: [],
    pending: 0,
    recent: [],
    server: true,
    sources: 0,
  },
};
const fakeCall = async <M extends Method>(
  method: M,
  ..._params: Params<M> extends undefined ? [] : [Params<M>]
): Promise<Result<M>> =>
  ANSWERS[method] ?? (await new Promise<never>(vi.fn<() => void>()));
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  call: fakeCall,
}));
let state: State;
vi.mock(import("../src/renderer/src/store"), async (original) => ({
  ...(await original()),
  useStore: <T,>(select: (s: State) => T): T => select(state),
}));

const { createRoot } = await import("react-dom/client");
const { Hub } = await import("../src/renderer/src/components/Hubs");
const { OrgPage } = await import("../src/renderer/src/components/OrgChart");
const { ConnectorsPage, InboxPage, SettingsPage } =
  await import("../src/renderer/src/components/Pages");
const { ReportPage } = await import("../src/renderer/src/components/Report");
const { RoutinesPage } =
  await import("../src/renderer/src/components/Routines");
const { SkillsPage } = await import("../src/renderer/src/components/Skills");
const { UsagePage } = await import("../src/renderer/src/components/Usage");
const { VaultPage } = await import("../src/renderer/src/components/Vault");
const { WikiView } = await import("../src/renderer/src/components/Wiki");
const { setAgentAccess } = await import("../src/renderer/src/postgres-agents");
const { setServed } = await import("../src/renderer/src/served");
const { getState } = await import("../src/renderer/src/store");

const LIA: Agent = {
  archived: false,
  color: "sky",
  computer: false,
  effort: "low",
  grants: {},
  handle: "lia",
  id: "a1",
  instructions: "",
  limit: 0,
  memory: "auto",
  modelId: "sonnet",
  name: "Lia",
  role: "",
  used: 0,
};
const SKILL: Skill = {
  agents: [],
  body: "Check the total.",
  createdAt: 1,
  description: "Before an invoice goes out",
  id: "k1",
  name: "Check an invoice",
  source: "",
  state: "active",
  updatedAt: 1,
};

const read = (path: string): Buffer =>
  readFileSync(new URL(`../${path}`, import.meta.url));

// One font in the place of the machine's own, which the app writes with: how much room a word takes is the same everywhere.
const LETTERS = {
  latin: "U+0000-00FF, U+0131",
  "latin-ext": "U+0100-0130, U+0132-02BA",
};
const fonts = Object.entries(LETTERS)
  .map(([set, range]) => {
    const file = read(
      `node_modules/@fontsource-variable/inter/files/inter-${set}-opsz-normal.woff2`
    );
    return `@font-face { font-family: "Inter Variable"; font-weight: 100 900; unicode-range: ${range};
      src: url(data:font/woff2;base64,${file.toString("base64")}) }`;
  })
  .join("\n");
const css = [
  "styles",
  "skins",
  "desktop",
  "rail",
  "docs",
  "leve",
  "completo",
  "postgres-agents",
]
  .map((name) => read(`src/renderer/src/${name}.css`).toString("utf-8"))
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

let view: View;
beforeAll(async () => {
  if (browser) {
    view = await browser.newPage();
  }
});

afterAll(async () => {
  await browser?.close();
});

interface Shown {
  // Whether agents answer on that server.
  answers?: boolean;
  page: () => ReactNode;
  state?: Partial<State>;
  // The time zone of a server on PostgreSQL; without one, the page is on a computer of its own.
  zone?: string;
}
const draw = async (lang: Lang, shown: Shown): Promise<string> => {
  const { answers = true, page, zone } = shown;
  setLang(lang);
  const methods: Method[] = ["listRoutines", "saveRoutine", "usage"];
  setServed(
    zone === undefined ? {} : { postgres: { methods, timeZone: zone } }
  );
  setAgentAccess({
    manage: true,
    service: answers ? "available" : "unavailable",
  });
  const now = getState();
  const settings: Settings = {
    ...now.settings,
    language: lang,
    // Cards moved by hand, which can be tidied up.
    orgLayout: { a1: { x: 1, y: 1 } },
  };
  state = {
    ...now,
    agents: [LIA],
    people: [{ about: "", id: "ana", name: "Ana", role: "owner" }],
    ready: true,
    settings,
    skills: [SKILL],
    you: "ana",
    ...shown.state,
  };
  const at = dom.document.querySelector("#root")!;
  const root = createRoot(at);
  await act(async () => {
    root.render(page());
  });
  const { innerHTML } = at;
  await act(async () => {
    root.unmount();
  });
  return innerHTML;
};

interface Box {
  bottom: number;
  left: number;
  right: number;
  top: number;
}
interface Thing extends Box {
  cut: boolean;
  text: string;
}
interface Top {
  // What else is there: the title, the way back and the menu's button.
  around: Thing[];
  head: Box;
  things: Thing[];
}
// What is seen of these, to the pixel. The browser runs it.
const measured = (all: Element[]): Thing[] =>
  all
    .filter((thing) => thing.getClientRects().length > 0)
    .map((thing) => {
      const { bottom, left, right, top } = thing.getBoundingClientRect();
      return {
        bottom: Math.round(bottom),
        cut: thing.scrollWidth > thing.clientWidth,
        left: Math.round(left),
        right: Math.round(right),
        text: thing.textContent.trim(),
        top: Math.round(top),
      };
    });
const topOf = async (width: number, lang: Lang, shown: Shown): Promise<Top> => {
  const drawn = await draw(lang, shown);
  await view.setViewportSize({ height: 700, width });
  await view.setContent(`<!doctype html><html data-skin="desktop" style='--font: "Inter Variable"; --i-display: var(--font)'>
    <style>${fonts}${css} * { animation: none !important }</style>
    <div id="root"><div class="app"><button class="mobile-nav">Menu</button><aside class="sidebar"></aside>
    <main class="main">${drawn}</main></div></div>`);
  await view.evaluate(async () => {
    await document.fonts.ready;
  });
  const seen = async (what: string): Promise<Thing[]> =>
    await view.locator(what).evaluateAll(measured);
  const [head] = await seen(".phead");
  return {
    around: await seen(".phead__title, .phead__back, .mobile-nav"),
    head: head!,
    things: await seen(
      ".phead__actions :is(button, label, span.muted, .wk-ro)"
    ),
  };
};

const apart = (a: Box, b: Box): boolean =>
  a.right <= b.left ||
  b.right <= a.left ||
  a.bottom <= b.top ||
  b.bottom <= a.top;
// What can't be read or reached whole: past an edge of the page, cut, or with something else over it.
const lost = ({ around, head, things }: Top): string[] =>
  things
    .filter(
      (thing) =>
        thing.left < head.left ||
        thing.right > head.right ||
        thing.bottom > head.bottom ||
        thing.cut ||
        [...around, ...things].some(
          (other) => other !== thing && !apart(other, thing)
        )
    )
    .map(({ text }) => text);
// Whether each is beside the others, and none above or below.
const onOneLine = ({ things }: Top): boolean =>
  Math.max(...things.map(({ top }) => top)) <
  Math.min(...things.map(({ bottom }) => bottom));

const LANGS = ["en", "pt", "tr"] as const;
const across = <T,>(
  widths: readonly number[],
  what: readonly T[]
): [number, Lang, T][] =>
  widths.flatMap((width) =>
    LANGS.flatMap((lang) =>
      what.map((one): [number, Lang, T] => [width, lang, one])
    )
  );

const routines = (zone: string, answers = true): Shown => ({
  answers,
  page: () => (
    <Hub tab="routines">
      <RoutinesPage />
    </Hub>
  ),
  zone,
});
const ZONES = ["America/Fortaleza", "America/Argentina/Buenos_Aires"];

describe.skipIf(!browser)("the server's time zone, above the routines", () => {
  it.each(across([320, 390, 480, 760, 1280], ZONES))(
    "at %i, in %s, is whole for %s, with the button to make one",
    async (width, lang, zone) => {
      const top = await topOf(width, lang, routines(zone));
      expect(top.things.map(({ text }) => text)).toStrictEqual([
        L("ui.routines.serverClock", { zone }),
        L("ui.routines.newRoutine"),
      ]);
      expect(lost(top)).toStrictEqual([]);
      // The button keeps to the right edge, as without the note.
      expect(top.things.at(-1)?.right).toBe(top.head.right);
    }
  );

  // Wider than a phone, as it was. With the sidebar open, a window of 761 still hides the start of it (#675).
  it.each(across([761, 1280], ZONES))(
    "at %i, in %s, stays on the button's line for %s",
    async (width, lang, zone) => {
      const top = await topOf(width, lang, routines(zone));
      expect(top.things).toHaveLength(2);
      expect(onOneLine(top)).toBeTruthy();
      expect(top.things.at(-1)?.right).toBe(top.head.right);
    }
  );
});

// Every other page with something at its top, and how much.
const PAGES: [string, number, Shown][] = [
  [
    "the routines while no agent answers",
    2,
    routines("America/Fortaleza", false),
  ],
  [
    "the week's report",
    3,
    {
      page: () => (
        <Hub tab="report">
          <ReportPage />
        </Hub>
      ),
    },
  ],
  [
    "the usage",
    1,
    {
      page: () => (
        <Hub tab="usage">
          <UsagePage />
        </Hub>
      ),
      zone: "UTC",
    },
  ],
  [
    "the wiki",
    4,
    {
      page: () => (
        <Hub tab="wiki">
          <WikiView />
        </Hub>
      ),
      state: { view: { kind: "wiki" } },
    },
  ],
  [
    "the skills",
    3,
    {
      page: () => (
        <Hub tab="skills">
          <SkillsPage />
        </Hub>
      ),
    },
  ],
  [
    "a skill",
    2,
    {
      page: () => (
        <Hub tab="skills">
          <SkillsPage id="k1" />
        </Hub>
      ),
    },
  ],
  [
    "a new page of the wiki",
    2,
    {
      page: () => <WikiView />,
      state: { view: { edit: true, kind: "wiki", title: "" } },
    },
  ],
  ["the vault", 2, { page: () => <VaultPage /> }],
  ["the team", 2, { page: () => <OrgPage /> }],
  [
    "the connectors",
    1,
    {
      page: () => <ConnectorsPage />,
      state: { tabs: { connectors: "services" } },
    },
  ],
  [
    "the marketplace",
    2,
    {
      page: () => <ConnectorsPage />,
      state: { tabs: { connectors: "market" } },
    },
  ],
  ["what waits for me", 1, { page: () => <InboxPage /> }],
  ["the settings", 1, { page: () => <SettingsPage /> }],
];

const everywhere = (widths: readonly number[]) =>
  across(widths, PAGES).map(
    ([width, lang, [name, many, shown]]) =>
      [width, lang, name, many, shown] as const
  );

describe.skipIf(!browser)("what a page has at its top", () => {
  it.each(everywhere([320, 390, 760]))(
    "at %i, in %s, is whole on %s",
    async (width, lang, _, many, shown) => {
      const top = await topOf(width, lang, shown);
      expect(top.things).toHaveLength(many);
      expect(lost(top)).toStrictEqual([]);
    }
  );

  it.each(everywhere([761]))(
    "at %i, in %s, stays on one line on %s",
    async (width, lang, _, many, shown) => {
      const top = await topOf(width, lang, shown);
      expect(top.things).toHaveLength(many);
      expect(onOneLine(top)).toBeTruthy();
    }
  );
});
