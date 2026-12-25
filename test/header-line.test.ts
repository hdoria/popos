// The workspace over the sidebar and the conversation's header are one line across the window. Only a browser can
// tell: the two are in different columns, and where each one's middle falls is the stylesheets' alone.
import { existsSync, readFileSync } from "node:fs";

import { chromium } from "playwright";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// In the order main.tsx loads them.
const css = ["styles", "skins", "desktop", "rail", "leve", "completo"]
  .map((name) =>
    readFileSync(
      new URL(`../src/renderer/src/${name}.css`, import.meta.url),
      "utf-8"
    )
  )
  .join("\n");

const page = (skin: string, density: string, os: string): string => `
  <!doctype html><html data-skin="${skin}" data-os="${os}"><style>${css}</style>
  <div class="app" data-density="${density}">
    <aside class="sidebar">
      <div class="bar-head ${skin === "papel" ? "" : "has-landscape"}">
        <div class="bar-head__art"></div>
        <div class="workspace">
          <span class="workspace__logo">G</span>
          <div class="workspace__actions"><button class="icon-btn icon-btn--sm"></button></div>
        </div>
      </div>
      <nav class="rail"></nav>
    </aside>
    <main class="main"><header class="topbar">
      <div class="topbar__title"><h1>planning</h1></div>
    </header></main>
  </div>`;

describe.skipIf(!existsSync(chromium.executablePath()))(
  "the line of headers",
  () => {
    let browser: Browser;
    beforeAll(async () => {
      browser = await chromium.launch({ headless: true });
    });

    afterAll(async () => {
      await browser.close();
    });

    const measure = async (
      skin: string,
      density: string,
      height: number,
      os = ""
    ): Promise<{ bottoms: number[]; middles: number[] }> => {
      const view = await browser.newPage({
        reducedMotion: "reduce",
        viewport: { height, width: 1280 },
      });
      await view.setContent(page(skin, density, os));
      // A page rises into place when it opens: measure where it lands.
      await view.evaluate(() => {
        for (const animation of document.getAnimations()) {
          animation.finish();
        }
      });
      const boxes = await Promise.all(
        [
          ".bar-head",
          ".topbar",
          ".workspace__logo",
          ".workspace__actions",
          ".topbar h1",
        ].map(async (selector) => await view.locator(selector).boundingBox())
      );
      await view.close();
      const [bar, topbar, ...inside] = boxes.map((box) => ({
        bottom: box!.y + box!.height,
        middle: box!.y + box!.height / 2,
      }));
      return {
        bottoms: [bar!.bottom, topbar!.bottom],
        middles: inside.map(({ middle }) => middle),
      };
    };

    it.each([
      ["papel", "normal", 800],
      ["papel", "roomy", 800],
      ["papel", "compact", 800],
      ["papel", "normal", 600],
      ["mata", "normal", 800],
      ["mata", "compact", 800],
      ["mata", "normal", 600],
      ["mata", "normal", 440],
    ])(
      "has one middle, in %s, %s, in a window %i tall",
      async (skin, density, height) => {
        const { middles } = await measure(skin, density, height);
        const [logo = 0] = middles;
        for (const middle of middles) {
          expect(Math.abs(middle - logo)).toBeLessThanOrEqual(0.5);
        }
      }
    );

    // The window's buttons are at one height (BUTTONS_IN_PAGE in src/main/servers.ts), whatever the density.
    it.each([
      ["papel", "normal"],
      ["papel", "compact"],
      ["mata", "normal"],
      ["mata", "compact"],
    ])(
      "has the middle of a Mac's window buttons, in %s, %s",
      async (skin, density) => {
        const { middles } = await measure(skin, density, 800, "mac");
        for (const middle of middles) {
          expect(Math.abs(middle - 30)).toBeLessThanOrEqual(0.51);
        }
      }
    );

    // The list at its narrowest (SIDEBAR_MIN), at its default width, and wide.
    it.each([200, 260, 480])(
      "keeps where the workspace is on one line, with the list at %i",
      async (width) => {
        const view = await browser.newPage({
          reducedMotion: "reduce",
          viewport: { height: 800, width: 1280 },
        });
        await view.setContent(
          page("praia", "normal", "mac")
            .replace("<html", `<html style="--sidebar-w:${width}px"`)
            .replace(
              '<span class="workspace__logo">G</span>',
              `<div class="workspace-picker ws-menu"><button class="workspace-picker__button">
              <span class="workspace__logo">G</span>
              <span class="workspace__text"><span class="workspace__name">Grupo</span>
              <span class="workspace__where"><svg width="11" height="11"></svg> no servidor</span></span>
              <span class="ws-menu__caret"><svg width="12" height="12"></svg></span>
            </button></div>`
            )
        );
        const [text, where] = await view.evaluate(() =>
          [".workspace__text", ".workspace__where"].map((selector) => {
            const { height, top } = document
              .querySelector(selector)!
              .getBoundingClientRect();
            return { height, middle: top + height / 2 };
          })
        );
        await view.close();
        expect(where!.height).toBeLessThan(18);
        expect(Math.abs(text!.middle - 30)).toBeLessThanOrEqual(1);
      }
    );

    it.each(["normal", "compact"])(
      "ends in one place without a landscape, in %s",
      async (density) => {
        const { bottoms } = await measure("papel", density, 800);
        expect(bottoms[0]).toBe(bottoms[1]);
      }
    );
  }
);
