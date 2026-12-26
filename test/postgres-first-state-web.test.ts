// A page whose first state the server failed to read, on the built server with
// a PostgreSQL of its own, in Chromium: it starts over by itself, waiting a
// little longer each time, and opens once the database answers. And a page
// whose line of events is refused: it asks for the line again. Needs
// `npm run build`, Chromium (Playwright) and Docker: runs only with
// POSTGRES_PROOF=1.
import { existsSync } from "node:fs";

import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { withoutFirstSetup } from "./helpers/first-setup";
import { waitFor } from "./helpers/postgres-page";

const LATE = 120_000;
const APP = ".composer__field textarea";

let server: BuiltServer;
let browser: Browser;
let broken = false;
// What went wrong on the pages.
const problems: string[] = [];

// A table that, on these pages, only the first state reads: out of its place
// and back in it.
const breaks = async (): Promise<void> => {
  broken = true;
  await server.admin.query(
    "ALTER TABLE workspace_picture RENAME TO workspace_picture_away"
  );
};
const mends = async (): Promise<void> => {
  if (!broken) {
    return;
  }
  await server.admin.query(
    "ALTER TABLE workspace_picture_away RENAME TO workspace_picture"
  );
  broken = false;
};
// How many times the server failed to read a first state.
const failures = (): number =>
  server.log().split("[server] postgres snapshot failed").length - 1;

// The owner's page, open, and when it asked for its first state since then.
async function ownerPage(): Promise<{ asked: number[]; page: Page }> {
  const link = /^http\S+$/mu.exec(server.command("pair"))?.[0] ?? "";
  const context = await browser.newContext({
    locale: "pt-BR",
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => {
    problems.push(error.message);
  });
  await page.goto(link);
  await page.locator("form button").first().click();
  await page.locator(APP).waitFor();
  const asked: number[] = [];
  page.on("request", (request) => {
    if (/"method":"snapshot"/u.test(request.postData() ?? "")) {
      asked.push(Date.now());
    }
  });
  return { asked, page };
}

const tries = async (page: Page): Promise<string | null> =>
  await page.evaluate(() => sessionStorage.getItem("tucano:first-state-tries"));

const ready = builtServerReady && existsSync(chromium.executablePath());

describe.skipIf(!ready)("a page that can't open at first", () => {
  beforeAll(async () => {
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start({});
    await withoutFirstSetup(server.admin);
    browser = await chromium.launch({ headless: true });
  }, 300_000);

  // Also when a case fails while the table is away: its page would go on
  // starting over, and what went wrong on it would count for the next one.
  afterEach(async () => {
    await mends();
    await Promise.all(
      browser.contexts().map(async (context) => {
        await context.close();
      })
    );
    problems.length = 0;
  });

  afterAll(async () => {
    await browser?.close();
    await server?.clean();
  }, LATE);

  it(
    "opens by itself when only the first read failed",
    async () => {
      const { asked, page } = await ownerPage();
      const before = failures();
      await breaks();
      await page.reload();
      await waitFor("the failed read", () => failures() > before);
      await mends();
      await page.locator(APP).waitFor();
      expect(asked.length).toBeGreaterThan(1);
      await expect(tries(page)).resolves.toBeNull();
      expect(problems).toStrictEqual([]);
    },
    LATE
  );

  it(
    "waits longer each time while the reads go on failing, and opens after them",
    async () => {
      const { asked, page } = await ownerPage();
      await breaks();
      await page.reload();
      await waitFor("a fourth request", () => asked.length > 3, 60_000);
      await mends();
      await page.locator(APP).waitFor();
      const waits = asked.slice(1, 4).map((at, n) => at - (asked[n] ?? at));
      // 1 s, 2 s and 4 s, less what a busy machine takes to tell of a request.
      expect(waits[0]).toBeGreaterThan(900);
      expect(waits[1]).toBeGreaterThan(1800);
      expect(waits[2]).toBeGreaterThan(3600);
      await expect(tries(page)).resolves.toBeNull();
      expect(problems).toStrictEqual([]);
    },
    LATE
  );

  it(
    "opens by itself once its line of events is let through, without loading again",
    async () => {
      const { page } = await ownerPage();
      // As the server answers while its database is away.
      let lines = 0;
      await page.route("**/events", async (route) => {
        lines += 1;
        await (lines > 4 ? route.continue() : route.fulfill({ status: 503 }));
      });
      let loads = 0;
      page.on("request", (request) => {
        loads += request.isNavigationRequest() ? 1 : 0;
      });
      await page.reload();
      // The fifth line comes 7.5 to 15 s after the first.
      await page.locator(APP).waitFor({ timeout: 60_000 });
      expect(lines).toBe(5);
      expect(loads).toBe(1);
      expect(problems).toStrictEqual([]);
    },
    LATE
  );
});
