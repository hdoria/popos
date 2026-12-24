// The rail beside the list (rail.css) needs a browser: which part hides, and how
// wide each is, is the stylesheets' alone.
import { existsSync, readFileSync } from "node:fs";

import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const css = ["styles", "desktop", "rail", "skins", "leve"]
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
    await expect(widthOf(".sidebar")).resolves.toBe(80);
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
    await expect(widthOf(".bar-head")).resolves.toBe(80);
    await expect(
      view.locator(".rail__item").boundingBox()
    ).resolves.toMatchObject({ y });
    await show("is-collapsed is-peeking", WITH_RAIL);
    await expect(view.locator(".workspace").isVisible()).resolves.toBeTruthy();
  });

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

  it("does the same on a tablet, wide but with no mouse", async () => {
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
