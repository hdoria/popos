// The requests the pages of a PostgreSQL proof lost, and what each page showed,
// for when a test fails. Without them, a page that didn't get a file looks like
// one that is slow. What CI prints is public, and an address can carry a code
// that signs someone in, a routine's token or a file's name: only the paths
// known here are shown, and of a page only the app's own words.
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import type { BrowserContext, Page, Request } from "playwright";
import { afterEach, beforeEach, expect } from "vitest";

const SHOWN = 40;

type Lost = Pick<Request, "failure" | "method" | "postData" | "url">;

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

// Which call of the app (Method in src/shared/rpc.ts), and never what it took.
const CALL = /^\{(?:"id":\d+,)?"method":"(?<method>[A-Za-z]{1,40})"/u;
const shownCall = (request: Lost, address: string): string => {
  const method =
    address === "/rpc"
      ? CALL.exec(request.postData() ?? "")?.groups?.method
      : undefined;
  return method === undefined ? "" : ` ${method}`;
};

export const lostRequest = (request: Lost): string => {
  const address = shownAddress(request.url());
  return `${request.method()} ${address}${shownCall(request, address)}: ${request.failure()?.errorText ?? "no reason given"}`;
};

interface Screen {
  // Still the screen the server sends, or the app's own before its first state.
  opening: boolean;
  // Its headings and notices.
  texts: string[];
  url: string;
}

// The app's words in every language, but the ones that take a name or a number.
const ownWords = (): Set<string> =>
  new Set(
    ["en", "pt", "tr"].flatMap((language) => {
      const file = new URL(`../../locales/${language}.json`, import.meta.url);
      const catalog: unknown = JSON.parse(readFileSync(file, "utf-8"));
      return Object.values(catalog ?? {}).filter(
        (words): words is string =>
          typeof words === "string" && !/[{<]/u.test(words)
      );
    })
  );
// Shorter than this, words found inside a text may be someone's.
const SENTENCE = 25;
const shownText = (text: string, words: Set<string>): string => {
  if (words.has(text)) {
    return text;
  }
  const inside = [...words].filter(
    (own) => own.length >= SENTENCE && text.includes(own)
  );
  return ["…", ...inside].join(" ");
};

export const shownOn = ({ opening, texts, url }: Screen): string => {
  const address = shownAddress(url);
  if (opening) {
    return `${address}: the opening screen`;
  }
  const words = ownWords();
  const shown = texts
    .slice(0, SHOWN)
    .map((text) => shownText(text.trim(), words));
  return `${address}: ${shown.join(" | ") || "no heading and no notice"}`;
};

// A page that hangs doesn't hold the others back, nor the test's end.
const LOOK_MS = 3000;
const lookAt = async (page: Page): Promise<string> => {
  const look = async (): Promise<string> => {
    const screen = await page.evaluate(() => ({
      opening: document.querySelector(".boot-wait") !== null,
      texts: [
        ...document.querySelectorAll(
          "h1, h2, h3, [role=alert], .note--error, .toast"
        ),
      ]
        .filter((shown) => shown.checkVisibility())
        .map((shown) => shown.textContent),
    }));
    return shownOn({ ...screen, url: page.url() });
  };
  try {
    return await Promise.race([
      look(),
      sleep(LOOK_MS, "no answer from the page", { ref: false }),
    ]);
  } catch {
    return "gone before it could be read";
  }
};

const watch = async (): Promise<void> => {
  const { _electron: electron, chromium } = await import("playwright");
  // In the order they opened, from 1: any that a test before left open first.
  let pages: Page[] = [];
  const lost: { at: number; what: string }[] = [];
  const numberOf = (request: Request): string => {
    try {
      const nth = pages.indexOf(request.frame().page()) + 1;
      return nth === 0 ? "" : `page ${String(nth)}  `;
    } catch {
      // A service worker's, or of a page that was only starting to load.
      return "";
    }
  };
  const listen = (context: BrowserContext): void => {
    // The desktop app's window is there already.
    pages.push(...context.pages());
    context.on("page", (page) => {
      pages.push(page);
    });
    context.on("requestfailed", (request) => {
      lost.push({
        at: Date.now(),
        what: `${numberOf(request)}${lostRequest(request)}`,
      });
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
    pages = pages.filter((page) => !page.isClosed());
  });
  afterEach(async ({ task }) => {
    if (task.result?.state !== "fail") {
      return;
    }
    const lines = lost
      .slice(-SHOWN)
      .map(
        ({ at, what }) => `${((at - started) / 1000).toFixed(1)} s  ${what}`
      );
    const screens = await Promise.all(
      pages.map(async (page, i) =>
        page.isClosed() ? [] : [`page ${String(i + 1)}  ${await lookAt(page)}`]
      )
    );
    // None, when the test closed them on its way out.
    const shown = screens.flat();
    // oxlint-disable-next-line no-console -- this is for whoever reads the failed run
    console.error(
      [
        `Requests the pages lost in this test: ${String(lost.length)}${lost.length > SHOWN ? `, the last ${String(SHOWN)} here` : ""}`,
        ...lines,
        ...(shown.length === 0 ? [] : ["What its pages showed:", ...shown]),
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
