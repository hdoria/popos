// The requests the pages of a PostgreSQL proof lost, shown when a test fails.
// Without them, a page that didn't get a file looks like one that is slow.
// What CI prints is public, and an address can carry a code that signs someone
// in: its query and fragment are left out, and the token in a routine's path.
import { readFileSync } from "node:fs";

import type { Request } from "playwright";
import { afterEach, beforeEach, expect } from "vitest";

const SHOWN = 40;

type Lost = Pick<Request, "failure" | "method" | "url">;

export const lostRequest = (request: Lost): string => {
  const { hostname, pathname, protocol } = new URL(request.url());
  const web = protocol === "http:" || protocol === "https:";
  // What follows blob: or data: is the content's own.
  const path = web
    ? pathname.replace(/^\/gatilho\/.*/u, "/gatilho/…")
    : `${protocol}…`;
  const from =
    web && hostname !== "127.0.0.1" && hostname !== "localhost"
      ? " (another site)"
      : "";
  return `${request.method()} ${path}${from}: ${request.failure()?.errorText ?? "no reason given"}`;
};

const watch = async (): Promise<void> => {
  const { chromium } = await import("playwright");
  const lost: { at: number; what: string }[] = [];
  const launch = chromium.launch.bind(chromium);
  chromium.launch = async (options) => {
    const browser = await launch(options);
    browser.on("context", (context) => {
      context.on("requestfailed", (request) => {
        lost.push({ at: Date.now(), what: lostRequest(request) });
      });
    });
    return browser;
  };
  let started = 0;
  beforeEach(() => {
    started = Date.now();
    lost.length = 0;
  });
  afterEach(({ task }) => {
    if (task.result?.state !== "fail") {
      return;
    }
    const lines = lost
      .slice(-SHOWN)
      .map(
        ({ at, what }) => `${((at - started) / 1000).toFixed(1)} s  ${what}`
      );
    // oxlint-disable-next-line no-console -- this is for whoever reads the failed run
    console.error(
      [
        `Requests the pages lost in this test: ${String(lost.length)}${lost.length > SHOWN ? `, the last ${String(SHOWN)} here` : ""}`,
        ...lines,
      ].join("\n")
    );
  });
};

// Loaded for every test file: only those of the proof that open a browser wait
// for Playwright.
const file = expect.getState().testPath;
if (
  process.env.POSTGRES_PROOF === "1" &&
  file !== undefined &&
  /from ["']playwright["']/u.test(readFileSync(file, "utf-8"))
) {
  await watch();
}
