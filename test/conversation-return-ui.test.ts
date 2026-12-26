// Leaving a conversation of the desktop app halfway up and coming back, while the message being read goes away: laid out
// and scrolled by a real browser, on the screen's own code (test/fixtures/conversation-return.tsx). Playwright's
// Chromium when this machine has it, otherwise the Chrome installed; with neither, skipped.
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Talk } from "./fixtures/conversation-return";

declare global {
  interface Window {
    talk?: Talk;
  }
}

const FIXTURE = "test/fixtures/conversation-return.tsx";
const launch = async (): Promise<Browser | undefined> => {
  try {
    return await chromium.launch(
      existsSync(chromium.executablePath()) ? {} : { channel: "chrome" }
    );
  } catch {
    return undefined;
  }
};
const browser = await launch();
vi.setConfig({
  // A busy machine takes its time to load the page and lay it out; a check that passes ends at once.
  expect: { poll: { timeout: 15_000 } },
  hookTimeout: 120_000,
  testTimeout: 120_000,
});

let server: ViteDevServer;
let address = "";

// What the page's `talk` answers, asked from here.
const where = async (page: Page): Promise<ReturnType<Talk["where"]>> => {
  const seen = await page.evaluate(() => window.talk?.where());
  if (!seen) {
    throw new Error("The page has no conversation");
  }
  return seen;
};
const asked = async (page: Page): Promise<string[] | undefined> =>
  await page.evaluate(() => window.talk?.asks);
const unread = async (page: Page): Promise<number | undefined> =>
  await page.evaluate(() => window.talk?.unread());
const open = async (page: Page, id: string): Promise<void> => {
  await page.evaluate((to) => {
    window.talk?.open(to);
  }, id);
  await page.waitForSelector(`.messages > [data-id]`);
};
const remove = async (page: Page, ids: string[]): Promise<void> => {
  await page.evaluate((gone) => {
    window.talk?.remove(gone);
  }, ids);
};
const arrive = async (page: Page, n: number): Promise<void> => {
  await page.evaluate((at) => {
    window.talk?.arrive(at);
  }, n);
};
// The app opens again: only the latest messages are there, and what was read is still kept.
const restart = async (page: Page): Promise<void> => {
  await page.reload();
  await page.waitForFunction(() => window.talk !== undefined);
};
const readUpTo = async (page: Page, id: string): Promise<void> => {
  await page.evaluate(async (row) => {
    await window.talk?.readUpTo(row);
  }, id);
  await expect
    .poll(async () => await where(page))
    .toMatchObject({ offset: -10, row: id });
};
const visit = async (
  search: string,
  check: (page: Page) => Promise<void>
): Promise<void> => {
  const context = await browser?.newContext({
    viewport: { height: 800, width: 1000 },
  });
  const page = await context?.newPage();
  if (!page) {
    throw new Error("There is no browser");
  }
  page.setDefaultTimeout(120_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.goto(`${address}?${search}`);
    await page.waitForFunction(() => window.talk !== undefined);
    await open(page, "long");
    await check(page);
    expect(errors).toStrictEqual([]);
  } finally {
    await context?.close();
  }
};

describe.skipIf(!browser)("coming back to a conversation", () => {
  beforeAll(async () => {
    server = await createServer({
      appType: "custom",
      cacheDir: path.join(tmpdir(), "conversation-return-vite"),
      configFile: false,
      optimizeDeps: {
        entries: [FIXTURE],
        include: ["react/jsx-runtime", "react/jsx-dev-runtime"],
      },
      oxc: { jsx: { runtime: "automatic" } },
      resolve: { dedupe: ["react", "react-dom"] },
      server: { hmr: false, host: "127.0.0.1", port: 0 },
    });
    server.middlewares.use((request, response, next) => {
      if (!/^\/(?:\?.*)?$/u.test(request.url ?? "")) {
        next();
        return;
      }
      response.setHeader("Content-Type", "text/html");
      response.end(
        `<!doctype html><html><body><div id="root"></div><script type="module" src="/${FIXTURE}"></script></body></html>`
      );
    });
    await server.listen();
    address = server.resolvedUrls?.local[0] ?? "";
  });

  afterAll(async () => {
    await browser?.close();
    await server.close();
  });

  it.each(["", "leve"])(
    "opens on the message after the one that was deleted, and stays there (%s)",
    async (mode) => {
      await visit(mode, async (page) => {
        await readUpTo(page, "long-235");
        await open(page, "other");
        await remove(page, ["long-235"]);
        await arrive(page, 260);
        await expect.poll(async () => await unread(page)).toBe(1);
        await open(page, "long");
        await expect
          .poll(async () => await where(page))
          .toMatchObject({ offset: 0, row: "long-236" });
        // Leve reads no further back; Completo asks for the message once, and nothing more.
        await expect(asked(page)).resolves.toStrictEqual(
          mode === "leve" ? [] : ["long-235"]
        );
        // What came meanwhile was read on opening, as always.
        await expect.poll(async () => await unread(page)).toBe(0);
        // From here the person goes on reading, and what comes now neither takes them to the end nor back.
        await readUpTo(page, "long-240");
        const { end } = await where(page);
        expect(end).toBeGreaterThan(1000);
        await arrive(page, 261);
        await expect
          .poll(async () => {
            const now = await where(page);
            return now.end;
          })
          .toBeGreaterThan(end);
        await expect(where(page)).resolves.toMatchObject({
          offset: -10,
          row: "long-240",
        });
        await expect(unread(page)).resolves.toBe(0);
        await expect(page.locator(".messages__jump-btn").count()).resolves.toBe(
          1
        );
      });
    }
  );

  it("goes back to a message that is still there, on this page or on one before it", async () => {
    await visit("", async (page) => {
      await readUpTo(page, "long-235");
      await open(page, "other");
      await open(page, "long");
      const same = { offset: -10, row: "long-235" };
      await expect.poll(async () => await where(page)).toMatchObject(same);
      await readUpTo(page, "long-130");
      await open(page, "other");
      await restart(page);
      await open(page, "long");
      await expect
        .poll(async () => await where(page))
        .toMatchObject({ offset: -10, row: "long-130" });
      const asks = await asked(page);
      expect(asks?.at(0)).toBe("long-130");
    });
  });

  it("takes no answer for no message, and keeps the place for the next time", async () => {
    await visit("", async (page) => {
      await readUpTo(page, "long-130");
      await open(page, "other");
      await restart(page);
      await page.evaluate(() => {
        window.talk?.refuse(true);
      });
      await open(page, "long");
      await expect.poll(async () => await asked(page)).toContain("refused");
      await open(page, "other");
      await page.evaluate(() => {
        window.talk?.refuse(false);
      });
      await open(page, "long");
      await expect
        .poll(async () => await where(page))
        .toMatchObject({ offset: -10, row: "long-130" });
    });
  });

  it("opens on the next message when the one deleted was pages back", async () => {
    await visit("", async (page) => {
      await readUpTo(page, "long-40");
      await open(page, "other");
      await remove(page, ["long-40"]);
      await restart(page);
      await open(page, "long");
      await expect
        .poll(async () => await where(page))
        .toMatchObject({ offset: 0, row: "long-41" });
      const asks = await asked(page);
      expect(asks?.slice(0, 2)).toStrictEqual(["long-40", "long-41"]);
    });
  });

  it("opens at the end when the ones near it are gone too, without reading the whole conversation", async () => {
    await visit("count=460", async (page) => {
      await readUpTo(page, "long-40");
      await open(page, "other");
      await remove(page, ["long-40", "long-41"]);
      await restart(page);
      await open(page, "long");
      await expect
        .poll(async () => await asked(page))
        .toStrictEqual(["long-40", "long-41"]);
      await expect
        .poll(async () => await where(page))
        .toMatchObject({ end: 0 });
      // At the end as in any conversation: what comes is followed.
      await arrive(page, 460);
      await page.waitForSelector('.messages > [data-id="long-460"]');
      await expect
        .poll(async () => await where(page))
        .toMatchObject({ end: 0 });
      await expect(asked(page)).resolves.toHaveLength(2);
    });
  });

  it("passes over a note the conversation leaves out", async () => {
    await visit("note=236", async (page) => {
      await readUpTo(page, "long-235");
      await open(page, "other");
      await remove(page, ["long-235", "long-237"]);
      await open(page, "long");
      await expect
        .poll(async () => await where(page))
        .toMatchObject({ offset: 0, row: "long-238" });
    });
  });

  it("opens at the end, and not on an empty screen, when what is near draws nothing", async () => {
    await visit("undrawn=237", async (page) => {
      await readUpTo(page, "long-235");
      await open(page, "other");
      await remove(page, ["long-235", "long-236"]);
      await open(page, "long");
      await expect
        .poll(async () => await where(page))
        .toMatchObject({ end: 0 });
      await page.waitForSelector('.messages > [data-id="long-259"]');
    });
  });

  it("goes back to the line of a routine's runs, also when the run that named it is deleted", async () => {
    await visit("quiet=230,231,232", async (page) => {
      await readUpTo(page, "no-news:long-230");
      await open(page, "other");
      await open(page, "long");
      await expect
        .poll(async () => await where(page))
        .toMatchObject({ offset: -10, row: "no-news:long-230" });
      await open(page, "other");
      await remove(page, ["long-230"]);
      await open(page, "long");
      await expect
        .poll(async () => await where(page))
        .toMatchObject({ offset: 0, row: "no-news:long-231" });
    });
  });
});
