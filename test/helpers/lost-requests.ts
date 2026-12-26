// The requests the pages of a PostgreSQL proof lost, shown when a test fails.
// Without them, a page that didn't get a file looks like one that is slow.
// What CI prints is public, and an address can carry a code that signs someone
// in, a routine's token or a file's name: only the paths known here are shown.
import { readFileSync } from "node:fs";

import type { BrowserContext, Request } from "playwright";
import { afterEach, beforeEach, expect } from "vitest";

const SHOWN = 40;

type Lost = Pick<Request, "failure" | "method" | "url">;

// Paths of ours that say nothing about anyone.
const KNOWN = new Set([
  "/",
  "/apple-touch-icon.png",
  "/brand.css",
  "/brand.json",
  "/brand/icon.png",
  "/events",
  "/favicon.png",
  "/folders",
  "/index.html",
  "/join",
  "/lost-app.js",
  "/manifest.webmanifest",
  "/pair",
  "/pair/new",
  "/readyz",
  "/rpc",
  "/session",
  "/sign-in",
  "/tucano-web.js",
  "/upload",
  "/viewing",
]);
// The built files, and of these others only what they are.
const BUILT = /^\/assets\/[\w.-]+$/u;
const KIND = /^\/(?:artifact|calls|doc|gatilho)\//u;

const shownAddress = (address: string): string => {
  if (!URL.canParse(address)) {
    return "an address that can't be read";
  }
  const { hostname, pathname, protocol } = new URL(address);
  if (protocol !== "http:" && protocol !== "https:") {
    // What follows blob: or data: is the content's own.
    return `${protocol}…`;
  }
  if (hostname !== "127.0.0.1" && hostname !== "localhost") {
    return "another site";
  }
  return KNOWN.has(pathname) || BUILT.test(pathname)
    ? pathname
    : `${KIND.exec(pathname)?.[0] ?? "/"}…`;
};

export const lostRequest = (request: Lost): string =>
  `${request.method()} ${shownAddress(request.url())}: ${request.failure()?.errorText ?? "no reason given"}`;

const watch = async (): Promise<void> => {
  const { _electron: electron, chromium } = await import("playwright");
  const lost: { at: number; what: string }[] = [];
  const listen = (context: BrowserContext): void => {
    context.on("requestfailed", (request) => {
      lost.push({ at: Date.now(), what: lostRequest(request) });
    });
  };
  const launch = chromium.launch.bind(chromium);
  chromium.launch = async (options) => {
    const browser = await launch(options);
    browser.on("context", listen);
    return browser;
  };
  const launchApp = electron.launch.bind(electron);
  electron.launch = async (options) => {
    const app = await launchApp(options);
    listen(app.context());
    return app;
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
  /(?:from |import\()["']playwright["']/u.test(readFileSync(file, "utf-8"))
) {
  await watch();
}
