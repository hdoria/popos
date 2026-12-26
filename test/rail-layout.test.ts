// The rail beside the list (rail.css) needs a browser: which part hides, and how
// wide each is, is the stylesheets' alone.
import { existsSync, readFileSync } from "node:fs";

import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const css = ["styles", "desktop", "rail", "skins", "leve", "completo"]
  .map((name) =>
    readFileSync(
      new URL(`../src/renderer/src/${name}.css`, import.meta.url),
      "utf-8"
    )
  )
  .join("\n");

const page = (app: string, sidebar: string): string => `
  <!doctype html><html data-os="mac"><style>${css}</style>
  <div class="app ${app}"><aside class="sidebar">${sidebar}</aside><main class="main"></main></div>`;

const WITH_RAIL = `
  <div class="bar-head has-landscape">
    <div class="bar-head__art"><svg class="landscape"></svg></div>
    <div class="workspace">Garden</div>
  </div>
  <nav class="rail"><div class="rail__row"><button class="rail__item">
    <svg width="18" height="18"></svg>
    <span class="rail__tip"><span class="rail__label">Knowledge</span></span>
  </button></div></nav>
  <div class="sidebar__list">Channels</div>`;

const item = (name: string, kind = ""): string => `
  <button class="rail__item ${kind}"><svg width="18" height="18"></svg>
  <span class="rail__tip"><span class="rail__label">${name}</span></span></button>`;
const row = (name: string): string =>
  `<div class="rail__row">${item(name)}</div>`;
const withServers = (count: number): string => `
  <div class="bar-head has-landscape"><div class="workspace">Garden</div></div>
  <nav class="rail">
    <div class="rail__servers">
      ${item("Server", "rail__server").repeat(count)}${item("Connect")}
    </div>
    <hr class="rail__sep">${item("Search")}${item("Bell")}<hr class="rail__sep">
    ${["Approvals", "Board", "Knowledge", "Operations", "Store"].map(row).join("")}
    <div class="rail__end"></div>
    ${item("Expand", "rail__expand")}${item("Settings", "rail__gear")}
    <button class="rail__item rail__me"><span class="avatar avatar--me" style="width: 28px; height: 28px">AF</span>
    <span class="rail__tip"><span class="rail__label">Ana Fictícia de Albuquerque</span></span></button>
  </nav>
  <div class="sidebar__list">Channels</div>`;

describe.skipIf(!existsSync(chromium.executablePath()))("the rail", () => {
  let browser: Browser;
  let view: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
    view = await browser.newPage({ reducedMotion: "reduce" });
  });

  afterAll(async () => {
    await browser.close();
  });

  const show = async (
    app: string,
    sidebar: string,
    width = 1280
  ): Promise<void> => {
    await view.setViewportSize({ height: 800, width });
    await view.setContent(page(app, sidebar));
  };
  const widthOf = async (selector: string): Promise<number | undefined> => {
    const box = await view.locator(selector).boundingBox();
    return box?.width;
  };

  it("stays when the list is hidden, and goes with it in focus", async () => {
    await show("", WITH_RAIL);
    await expect(widthOf(".sidebar")).resolves.toBe(312);
    await expect(view.locator(".rail__item").isVisible()).resolves.toBeTruthy();
    await expect(
      view.locator(".sidebar__list").isVisible()
    ).resolves.toBeTruthy();

    await show("is-collapsed", WITH_RAIL);
    // Room for the window's buttons, which macOS draws over it.
    await expect(widthOf(".sidebar")).resolves.toBe(92);
    await expect(view.locator(".rail__item").isVisible()).resolves.toBeTruthy();
    await expect(
      view.locator(".sidebar__list").isVisible()
    ).resolves.toBeFalsy();

    await show("is-focused", WITH_RAIL);
    await expect(view.locator(".rail__item").isVisible()).resolves.toBeFalsy();
    await expect(
      view.locator(".sidebar__list").isVisible()
    ).resolves.toBeFalsy();
  });

  it("keeps the landscape's drawing and the icons where they are when the list hides", async () => {
    await show("", WITH_RAIL);
    const art = await widthOf(".landscape");
    const { y } = (await view.locator(".rail__item").boundingBox())!;
    expect(art).toBe(312);
    await expect(view.locator(".workspace").isVisible()).resolves.toBeTruthy();
    await show("is-collapsed", WITH_RAIL);
    await expect(view.locator(".workspace").isVisible()).resolves.toBeFalsy();
    await expect(widthOf(".bar-head")).resolves.toBe(92);
    await expect(
      view.locator(".rail__item").boundingBox()
    ).resolves.toMatchObject({ y });
    await show("is-collapsed is-peeking", WITH_RAIL);
    await expect(view.locator(".workspace").isVisible()).resolves.toBeTruthy();
  });

  // The smallest window (900 × 600), and the same with the page's zoom one, two and three steps in.
  const sizes = [
    [900, 600],
    [900, 529],
    [750, 500],
    [761, 460],
    [761, 416],
    [625, 416],
  ] as const;

  it.each(
    sizes.flatMap(([width, height]) =>
      [2, 3, 8].map((count) => ({ count, height, width }))
    )
  )(
    "keeps $count servers, the settings and my face in reach at $width by $height",
    async ({ count, height, width }) => {
      await show("is-nav-open", withServers(count), width);
      await view.setViewportSize({ height, width });
      // Under 760 px it scrolls to its foot; above, it is in sight.
      const face = await view.locator(".rail__me").boundingBox();
      const foot = (face?.y ?? height) + (face?.height ?? 0);
      expect(width <= 760 ? 0 : Math.max(0, foot - height)).toBe(0);
      const missed = await view.evaluate(() =>
        [...document.querySelectorAll(".rail__item")].flatMap((button) => {
          button.scrollIntoView({ block: "nearest" });
          const { height: h, width: w, x, y } = button.getBoundingClientRect();
          const hit = document.elementFromPoint(x + w / 2, y + h / 2);
          return w === 0 || button.contains(hit) ? [] : [button.className];
        })
      );
      expect(missed).toStrictEqual([]);
    }
  );

  it("takes no room in Leve, which has none", async () => {
    await show("lv", "<div>Home</div>");
    await expect(widthOf(".sidebar")).resolves.toBe(260);
  });

  it("writes each name under its icon on a phone, where nothing hovers", async () => {
    await show("is-nav-open", WITH_RAIL, 390);
    await view.evaluate(() => {
      document.documentElement.dataset.skin = "olinda";
    });
    const label = view.locator(".rail__tip");
    await expect(
      label.evaluate((el) => {
        const { color, opacity, position } = getComputedStyle(el);
        const icon = getComputedStyle(el.closest(".rail__item")!).color;
        return { opacity, position, sameInkAsTheIcon: color === icon };
      })
    ).resolves.toStrictEqual({
      opacity: "1",
      position: "static",
      sameInkAsTheIcon: true,
    });
  });

  it("cuts a long name under my face instead of widening the phone's rail", async () => {
    await show("is-nav-open", withServers(0), 390);
    await expect(
      view.locator(".rail").evaluate((el) => el.scrollWidth - el.clientWidth)
    ).resolves.toBe(0);
    await expect(
      view
        .locator(".rail__me .rail__label")
        .evaluate((el) => el.scrollWidth > el.clientWidth)
    ).resolves.toBeTruthy();
  });

  it("writes the names under the icons on a tablet too, wide but with no mouse", async () => {
    const tablet = await browser.newPage({
      hasTouch: true,
      isMobile: true,
      viewport: { height: 820, width: 1180 },
    });
    await tablet.setContent(page("is-collapsed", WITH_RAIL));
    await expect(
      tablet.locator(".rail__tip").evaluate((el) => {
        const { opacity, position } = getComputedStyle(el);
        return { opacity, position };
      })
    ).resolves.toStrictEqual({ opacity: "1", position: "static" });
    await tablet.close();
  });

  it("slides the phone's drawer", async () => {
    await view.emulateMedia({ reducedMotion: "no-preference" });
    await show("", WITH_RAIL, 390);
    await expect(
      view
        .locator(".sidebar")
        .evaluate((el) => getComputedStyle(el).transitionProperty)
    ).resolves.toBe("transform");
    await view.emulateMedia({ reducedMotion: "reduce" });
  });
});
