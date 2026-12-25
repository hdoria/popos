// What to do with an agent, at the top of its page, needs a browser: where the buttons go is the stylesheets' alone.
// Without room beside the name, one of them went alone to the line below.
import { existsSync, readFileSync } from "node:fs";

import { chromium } from "playwright";
import type { Browser } from "playwright";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";

import { AgentHero } from "../src/renderer/src/components/AgentHero";
import type { Agent } from "../src/shared/types";

const css = ["styles", "desktop", "rail", "leve", "completo"]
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

const nothing = (): void => {
  // Nothing is typed here.
};
const LIA: Agent = {
  archived: false,
  color: "rose",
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
  owner: "ana",
  role: "",
  used: 0,
};
const LONG: Agent = {
  ...LIA,
  handle: "customer-support-in-the-second-half",
  name: "Customer support in the second half",
  role: "Answers whoever writes and hands over what it can't settle",
};

// The same top at each width. Every letter is as wide as the next, so that the fonts of the machine decide nothing.
const page = (
  agent: Agent,
  labels: readonly string[],
  widths: readonly number[]
): string => `
  <!doctype html><html><style>${css}
  .btn { font-family: monospace }</style>
  ${renderToStaticMarkup(
    widths.map((width) => (
      <div key={width} style={{ width }}>
        <AgentHero
          action={labels.map((label) => (
            <button className="btn btn--primary" key={label} type="button">
              {label}
            </button>
          ))}
          agent={agent}
          badge={<span className="tag">In test</span>}
          edits
          handleError={null}
          isNew={false}
          look={null}
          onLeave={nothing}
          onType={nothing}
        />
      </div>
    ))
  )}</html>`;

// "row": side by side. "each": a line each, as wide as the other. "alone": one of them left behind.
const placed = async (screen: number, html: string): Promise<string[]> => {
  const view = await browser?.newPage({
    viewport: { height: 600, width: screen },
  });
  if (!view) {
    throw new Error("no browser");
  }
  await view.setContent(html);
  const found = await view.locator(".agent-hero").evaluateAll((heroes) =>
    heroes.map((hero) => {
      const [one, two] = [...hero.querySelectorAll(".btn")].map((b) =>
        b.getBoundingClientRect()
      );
      const edge = hero.getBoundingClientRect().right;
      if (!one || !two || Math.max(one.right, two.right) > edge) {
        return "cut";
      }
      if (one.top === two.top) {
        return "row";
      }
      return one.left === two.left && Math.abs(one.width - two.width) < 1
        ? "each"
        : "alone";
    })
  );
  await view.close();
  return found;
};

// The widths of the top of the page: on a computer, down to a narrow window with the side bar open, and on a phone.
const WIDE = [780, 740, 710, 690, 664, 640, 600, 560, 529, 480, 440, 400, 385];
const PHONE = [528, 480, 414, 398, 380, 358, 343, 328, 288];

describe.skipIf(!browser)("the buttons beside an agent's face", () => {
  it.each([
    ["short words", LIA, ["Release to the team", "Message"]],
    ["longer words", LIA, ["Liberar para a equipe", "Mensagem"]],
    ["a long name and role", LONG, ["Liberar para a equipe", "Mensagem"]],
  ])("go down together with %s", async (_, agent, labels) => {
    await expect(
      placed(1280, page(agent, labels, WIDE))
    ).resolves.toStrictEqual(WIDE.map(() => "row"));
    const phone = await placed(560, page(agent, labels, PHONE));
    expect(phone).toHaveLength(PHONE.length);
    expect(phone).not.toContain("alone");
    expect(phone).not.toContain("cut");
  });

  it("take a line each on a phone when the words are too long", async () => {
    const labels = ["Make it available to everyone", "Send a message"];
    await expect(
      placed(560, page(LIA, labels, [358, 328]))
    ).resolves.toStrictEqual(["each", "each"]);
  });

  it("leave no empty line on a phone when there is none", async () => {
    const view = await browser?.newPage({
      viewport: { height: 600, width: 560 },
    });
    await view?.setContent(page(LIA, [], [358]));
    const heights = await view
      ?.locator(".agent-hero__body")
      .evaluate((body) => {
        const before = body.getBoundingClientRect().height;
        body.querySelector(".agent-hero__actions")?.remove();
        return [before, body.getBoundingClientRect().height];
      });
    await view?.close();
    expect(heights?.[0]).toBeGreaterThan(0);
    expect(heights?.[0]).toBe(heights?.[1]);
  });
});
