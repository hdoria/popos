// A page's tabs, and the groups of the settings, stay at the top while it scrolls, and on a phone the menu's button is
// there too, as it is over the way back of a page in Leve. Which one is over the other, and what a finger reaches, needs
// a browser.
import { existsSync, readFileSync } from "node:fs";

import { parseHTML } from "linkedom";
import { chromium } from "playwright";
import type { Browser, Page as View } from "playwright";
import type { ReactNode } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";

import { InHub } from "../src/renderer/src/components/hub-context";
import {
  settingsGroups,
  settingsStructure,
  settingsTabStructure,
} from "../src/renderer/src/settings-structure";
import { inLang, L } from "../src/shared/lang";
import type { Lang } from "../src/shared/lang";

// Where the app's components are drawn, to be measured in the browser as they come out.
const dom = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globalThis, {
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Node: dom.Node,
  window: dom.window,
});
const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { Page, Tabs } = await import("../src/renderer/src/components/Pages");
const { glideTo, SettingsGroups, SettingsJumps, SettingsSubject } =
  await import("../src/renderer/src/components/SettingsLayout");
const { Back } = await import("../src/renderer/src/components/leve/Leve");
const drawn = (what: ReactNode): string => {
  const at = dom.document.createElement("div");
  const root = createRoot(at);
  flushSync(() => {
    root.render(what);
  });
  const { innerHTML } = at;
  root.unmount();
  return innerHTML;
};

const read = (path: string): Buffer =>
  readFileSync(new URL(`../${path}`, import.meta.url));

// The app's own letters: how much room a tab takes is up to them, and not to the fonts of the machine.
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
  "leve",
  "leve-team",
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

afterAll(async () => {
  await browser?.close();
});

const LINES = Array.from({ length: 60 }, (_, line) => `Line ${line}`);
// An agent's page has the longest tabs (tabsOf, in PostgresAgentPage.tsx).
const agentPage = (): ReactNode => (
  <Page actions={<button type="button">Message</button>} title="Lia">
    <Tabs
      page="agent"
      tabs={[
        ["perfil", L("ui.pages.profile")],
        ["canais", L("ui.pages.channelsAndSkills")],
        ["ferramentas", L("ui.agentPage.toolsAndDocuments")],
        ["pessoas", L("ui.peopleRoles.people")],
      ]}
    />
    {LINES.map((line) => (
      <p className="line" key={line}>
        {line}
      </p>
    ))}
  </Page>
);
const hubPage = (): ReactNode => (
  <section className="hub">
    <header className="hub__head">Knowledge</header>
    <div className="hub__body">
      <InHub.Provider value>{agentPage()}</InHub.Provider>
    </div>
  </section>
);

// The settings, open at the first group (SettingsPage, in Pages.tsx).
const settingsPage = (): ReactNode => {
  const sections = settingsStructure({
    admin: true,
    owner: true,
    servers: true,
    team: true,
  });
  const shown = settingsTabStructure("geral", sections);
  return (
    <Page
      actions={<button type="button">Search</button>}
      title={L("ui.pages.settings")}
    >
      <div className="settings-page">
        <div className="settings-sticky">
          <SettingsGroups
            current="geral"
            groups={settingsGroups(sections)}
            onPick={vi.fn<() => void>()}
          />
          <SettingsJumps sections={shown} />
        </div>
        {shown.map((section) => (
          <SettingsSubject key={section.id} section={section}>
            {LINES.slice(0, 20).map((line) => (
              <p className="line" key={line}>
                {line}
              </p>
            ))}
          </SettingsSubject>
        ))}
      </div>
    </Page>
  );
};

const notice = (
  <div className="server-wait">
    <p>The server is slow to answer.</p>
  </div>
);
const noticedPage = (): ReactNode => (
  <>
    {notice}
    {agentPage()}
  </>
);
const noticedSettings = (): ReactNode => (
  <>
    {notice}
    {settingsPage()}
  </>
);

const BROWSER = "a browser";
const NOTCHED = "a phone with a notch";
const MAC = "a Mac's window";
// On a Mac, the window's own buttons come before the menu's: 90px on the screen, whatever the zoom (Workspaces.tsx).
// The narrowest window there has 900px.
const openingFor = (where: string, width: number): string =>
  where === MAC
    ? `<html data-os="mac" style="--buttons-w: ${(90 * width) / 900}px">`
    : "<html>";

const open = async (
  width: number,
  where = BROWSER,
  {
    lang = "en",
    leve = false,
    main = agentPage,
  }: { lang?: Lang; leve?: boolean; main?: () => ReactNode } = {}
): Promise<View> => {
  const view = await browser?.newPage({ viewport: { height: 700, width } });
  if (!view) {
    throw new Error("no browser");
  }
  const notch = where === NOTCHED ? 59 : 0;
  const style = css.replaceAll("env(safe-area-inset-top)", `${notch}px`);
  const shown = inLang(lang, () => drawn(main()));
  await view.setContent(`<!doctype html>${openingFor(where, width)}
    <style>${fonts}${style} * { animation: none !important }</style>
    <div id="root"><div class="app ${leve ? "lv" : ""}"><button class="mobile-nav">Menu</button>
    <aside class="${leve ? "lv-side" : "sidebar"}"></aside>
    <main class="${leve ? "lv-main" : "main"}">${shown}</main></div></div>`);
  await view.evaluate(async () => {
    await document.fonts.ready;
    document.addEventListener("click", ({ target }) => {
      document.body.dataset.tapped =
        target instanceof Element ? (target.textContent ?? "") : "";
    });
  });
  return view;
};

const scrollTo = async (view: View, top: number): Promise<void> => {
  await view.locator(".page__scroll").evaluate((page, to) => {
    page.scrollTop = to;
  }, top);
};

interface Box {
  bottom: number;
  left: number;
  right: number;
  top: number;
}
const boxes = async (view: View, what: string): Promise<Box[]> =>
  await view.locator(what).evaluateAll((all) =>
    all.map((element) => {
      const { bottom, left, right, top } = element.getBoundingClientRect();
      return { bottom, left, right, top };
    })
  );
const box = async (view: View, what: string): Promise<Box> => {
  const [one] = await boxes(view, what);
  if (!one) {
    throw new Error(`nothing to see as ${what}`);
  }
  return one;
};
const apart = (a: Box, b: Box): boolean =>
  a.right <= b.left ||
  b.right <= a.left ||
  a.bottom <= b.top ||
  b.bottom <= a.top;

// What a finger reaches at the very start of something.
const tapStart = async (
  view: View,
  { bottom, left, top }: Box
): Promise<string | undefined> => {
  await view.mouse.click(left + 2, (top + bottom) / 2);
  return await view.evaluate(() => document.body.dataset.tapped);
};

// What there is beside the menu's button and above what stays at the top, and the colors of it and of the page.
const seenAbove = async (
  view: View,
  width: number
): Promise<{ colors: string[]; seen: string[] }> => {
  const menu = await box(view, ".mobile-nav");
  const above = await view.locator(".page__scroll").evaluate(
    (page, [right, end]) =>
      // Its head goes by first, with its button, and then its text.
      [40, 60, 80, 100, 120, 600, 610, 620, 630].flatMap((top) => {
        page.scrollTop = top;
        return [56, right / 2, right - 24].flatMap((x) =>
          [1, end / 2, end].map(
            (y) => document.elementFromPoint(x, y)?.className ?? "nothing"
          )
        );
      }),
    [width, menu.bottom] as const
  );
  const seen = new Set(above);
  // On a Mac, it is as far to the right as the first of these.
  seen.delete("mobile-nav");
  // The groups of the settings bring some room of their own.
  seen.delete("settings-sticky");
  const colors = await view.evaluate(() =>
    [
      { of: ".main" },
      { of: ".page__scroll", part: "::before" },
      { of: ".settings-sticky" },
    ].flatMap(({ of, part }) =>
      [...document.querySelectorAll(of)].map(
        (what) => getComputedStyle(what, part).backgroundColor
      )
    )
  );
  return { colors: [...new Set(colors)], seen: [...seen] };
};

const PHONES = [390, 320].flatMap((width) =>
  [BROWSER, NOTCHED, MAC].map((where): [number, string] => [width, where])
);

describe.skipIf(!browser)("the tabs of a page on a phone", () => {
  it.each(PHONES)(
    "at %i, in %s, stay clear of the menu's button while it scrolls",
    async (width, where) => {
      const view = await open(width, where);
      await scrollTo(view, 600);
      const menu = await box(view, ".mobile-nav");
      const tabs = await boxes(view, ".tabs button");
      expect(menu.right - menu.left).toBe(36);
      expect(tabs.map((tab) => apart(tab, menu))).toStrictEqual(
        Array.from({ length: 4 }, () => true)
      );
      // No further down than they need.
      const bar = await box(view, ".tabs");
      expect(bar.top - menu.bottom).toBeGreaterThanOrEqual(0);
      expect(bar.top - menu.bottom).toBeLessThan(8);
      const first = await box(view, ".tabs button");
      await expect(tapStart(view, first)).resolves.toBe("Profile");
      await view.close();
    }
  );

  it.each(PHONES)(
    "at %i, in %s, have nothing of the page showing above them",
    async (width, where) => {
      const view = await open(width, where);
      const { colors, seen } = await seenAbove(view, width);
      expect(seen).toStrictEqual(["page__scroll"]);
      // All of the page's own color, so nothing shows through.
      expect(colors).toStrictEqual([expect.stringMatching(/^rgb\(/u)]);
      await view.close();
    }
  );

  it.each(PHONES)(
    "at %i, in %s, are in line with the rest before it scrolls",
    async (width, where) => {
      const view = await open(width, where);
      const menu = await box(view, ".mobile-nav");
      const head = await box(view, ".phead");
      const bar = await box(view, ".tabs");
      const line = await box(view, ".line");
      expect(head.top).toBeGreaterThan(menu.bottom);
      expect([bar.left, bar.right]).toStrictEqual([line.left, line.right]);
      // As far from the head as on a computer.
      expect(bar.top - head.bottom).toBeCloseTo(16, 0);
      const action = await box(view, ".phead__actions button");
      await expect(tapStart(view, action)).resolves.toBe("Message");
      await view.close();
    }
  );

  it.each(
    [390, 360, 320].flatMap((width) =>
      (["en", "pt", "tr"] as const).map((lang): [number, Lang] => [width, lang])
    )
  )("at %i, are all whole on the screen in %s", async (width, lang) => {
    const view = await open(width, BROWSER, { lang });
    const bar = await box(view, ".tabs");
    const tabs = await view.locator(".tabs button").evaluateAll((all) =>
      all.map((tab) => ({
        cut: tab.scrollWidth > tab.clientWidth,
        right: tab.getBoundingClientRect().right,
      }))
    );
    expect(tabs.map(({ cut }) => cut)).toStrictEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(tabs.at(-1)?.right).toBeLessThanOrEqual(bar.right);
    await view.close();
  });
});

describe.skipIf(!browser)("the tabs of a page elsewhere", () => {
  it.each([
    ["on a computer", 1280, agentPage],
    ["in a hub, below its head", 390, hubPage],
    ["on a phone, below a notice", 390, noticedPage],
  ] as const)("stay at the page's very top %s", async (_, width, main) => {
    const view = await open(width, BROWSER, { main });
    await scrollTo(view, 600);
    const bar = await box(view, ".tabs");
    const page = await box(view, ".page__scroll");
    const menu = await box(view, ".mobile-nav");
    expect(bar.top).toBe(page.top);
    expect(apart(bar, menu)).toBeTruthy();
    await view.close();
  });
});

const GROUPS = ".settings-groups__bar button";

// How far below the bar a subject's title stops once it is chosen: the app's own function, run by the browser.
const stopsAt = async (view: View, id: string): Promise<number> => {
  await view.evaluate(
    `(${glideTo.toString()})(document.querySelector(".page__scroll"), "${id}", false, { current: null })`
  );
  const bar = await box(view, ".settings-sticky");
  const title = await box(view, `#settings-${id}-title`);
  return title.top - bar.bottom;
};

describe.skipIf(!browser)("the groups of the settings on a phone", () => {
  it.each(
    PHONES.flatMap(([width, where]) =>
      (["en", "pt", "tr"] as const).map((lang): [number, string, Lang] => [
        width,
        where,
        lang,
      ])
    )
  )(
    "at %i, in %s, stay clear of the menu's button while it scrolls, in %s",
    async (width, where, lang) => {
      const view = await open(width, where, { lang, main: settingsPage });
      await scrollTo(view, 600);
      const menu = await box(view, ".mobile-nav");
      const groups = await boxes(view, GROUPS);
      expect(groups.map((group) => apart(group, menu))).toStrictEqual(
        Array.from({ length: 5 }, () => true)
      );
      // No further down than they need.
      const bar = await box(view, ".settings-groups__bar");
      expect(bar.top - menu.bottom).toBeGreaterThanOrEqual(0);
      expect(bar.top - menu.bottom).toBeLessThan(8);
      const first = await box(view, GROUPS);
      await expect(tapStart(view, first)).resolves.toBe(
        inLang(lang, () => L("ui.settingsStructure.you"))
      );
      await view.close();
    }
  );

  it.each(PHONES)(
    "at %i, in %s, have nothing of the page showing above them",
    async (width, where) => {
      const view = await open(width, where, { main: settingsPage });
      const { colors, seen } = await seenAbove(view, width);
      expect(seen).toStrictEqual(["page__scroll"]);
      // All of the page's own color, so nothing shows through.
      expect(colors).toStrictEqual([expect.stringMatching(/^rgb\(/u)]);
      await view.close();
    }
  );

  it.each(PHONES)(
    "at %i, in %s, leave the title of a chosen subject right below them",
    async (width, where) => {
      const view = await open(width, where, { main: settingsPage });
      const below = await stopsAt(view, "app-notifications");
      expect(below).toBeGreaterThanOrEqual(16);
      expect(below).toBeLessThan(24);
      await view.close();
    }
  );
});

describe.skipIf(!browser)("the groups of the settings elsewhere", () => {
  // A window has a strip at its top to drag it by, and a click there would not reach them.
  it.each([
    ["on a computer", 1280, BROWSER, settingsPage, 28],
    ["on a phone, below a notice", 390, BROWSER, noticedSettings, 0],
    ["in a Mac's window, below one", 390, MAC, noticedSettings, 28],
  ] as const)(
    "stop at the page's top %s",
    async (_, width, where, main, distance) => {
      const view = await open(width, where, { main });
      await scrollTo(view, 600);
      const bar = await box(view, ".settings-sticky");
      const page = await box(view, ".page__scroll");
      const menu = await box(view, ".mobile-nav");
      expect(bar.top - page.top).toBe(distance);
      expect(apart(bar, menu)).toBeTruthy();
      const below = await stopsAt(view, "app-notifications");
      expect(below).toBeGreaterThanOrEqual(16);
      expect(below).toBeLessThan(24);
      await view.close();
    }
  );
});

const back = (): ReactNode => (
  <Back label={L("ui.leve.leve.settings")} to={{ kind: "settings" }} />
);
// The pages of Leve with a way back near the menu's button.
const LEVE: [string, () => ReactNode][] = [
  [
    "a page of Completo",
    () => (
      <div className="lv-frame">
        {back()}
        <div className="lv-frame__body">Usage</div>
      </div>
    ),
  ],
  [
    "a colleague's page",
    () => (
      <div className="lv-cornered">
        {back()}
        <div className="lv-page">Lia</div>
      </div>
    ),
  ],
  [
    "a conversation",
    () => (
      <div className="lv-chat">
        <header className="lv-chat__head">
          {back()}
          <div className="lv-chat__title">
            <span>Invoices of the month</span>
          </div>
        </header>
      </div>
    ),
  ],
  [
    "a group",
    () => (
      <div className="lv-chat lvt-group-page">
        <header className="lv-chat__head lvt-ghead">
          {back()}
          <div className="lvt-ghead__title">
            <h1>Purchases</h1>
          </div>
        </header>
      </div>
    ),
  ],
  [
    "any other page",
    () => (
      <div className="lv-page">
        {back()}
        <h1 className="lv-title">Accounts</h1>
      </div>
    ),
  ],
  [
    "a page of what the team knows",
    () => (
      <div className="lv-page lv-wiki">
        <div className="lv-wiki__top">
          {back()}
          <button className="lv-btn" type="button">
            Edit
          </button>
        </div>
      </div>
    ),
  ],
];

describe.skipIf(!browser)("the way back in Leve on a phone", () => {
  it.each(
    PHONES.flatMap(([width, where]) =>
      LEVE.map(([page, main]): [number, string, string, () => ReactNode] => [
        width,
        where,
        page,
        main,
      ])
    )
  )(
    "at %i, in %s, is clear of the menu's button on %s",
    async (width, where, _, main) => {
      const view = await open(width, where, { leve: true, main });
      const menu = await box(view, ".mobile-nav");
      const way = await box(view, ".lv-back");
      expect(apart(way, menu)).toBeTruthy();
      expect(way.right).toBeLessThanOrEqual(width);
      // On the button's own line, or below it.
      const middle = (way.top + way.bottom - menu.top - menu.bottom) / 2;
      expect(middle === 0 || way.top >= menu.bottom).toBeTruthy();
      await expect(tapStart(view, way)).resolves.toContain("Settings");
      await view.close();
    }
  );
});
