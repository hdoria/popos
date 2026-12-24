// The worker a browser wakes for a notice (src/server/push-worker.ts), run as
// a browser runs it: what it shows, where a touch leads, and how it is served.
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createContext, runInContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { PUSH_WORKER, servePushWorker } from "../src/server/push-worker";

type Heard = (event: Record<string, unknown>) => void;
interface Shown {
  options: Record<string, unknown>;
  title: string;
}
interface Tab {
  focused: boolean;
  told: unknown[];
  url: string;
}

// Made in the worker's own world: the same words, in this one's objects.
const plain = (value: unknown): unknown => {
  const text = JSON.stringify(value);
  return JSON.parse(text);
};

// `home`: where the app is, which may be a folder of the address.
function worker(home: string, tabs: Tab[] = [], focusable = true) {
  const heard = new Map<string, Heard>();
  const shown: Shown[] = [];
  const opened: string[] = [];
  const self = {
    addEventListener: (name: string, on: Heard) => {
      heard.set(name, on);
    },
    clients: {
      claim: async () => {
        await Promise.resolve();
      },
      matchAll: async () =>
        await Promise.resolve(
          tabs.map((tab) => ({
            focus: async () => {
              await Promise.resolve();
              if (!focusable) {
                throw new Error("not from a touch");
              }
              tab.focused = true;
            },
            postMessage: (said: unknown) => {
              tab.told.push(plain(said));
            },
            url: tab.url,
          }))
        ),
      openWindow: async (url: string) => {
        await Promise.resolve();
        opened.push(url);
      },
    },
    location: { href: `${home}sw.js` },
    registration: {
      showNotification: async (title: string, options: object) => {
        await Promise.resolve();
        shown.push({ options: { ...options }, title });
      },
    },
    skipWaiting: () => {},
  };
  runInContext(PUSH_WORKER, createContext({ URL, encodeURIComponent, self }));
  const wake = async (name: string, event: object): Promise<void> => {
    const waits: Promise<unknown>[] = [];
    heard.get(name)?.({
      ...event,
      waitUntil: (work: Promise<unknown>) => {
        waits.push(work);
      },
    });
    await Promise.all(waits);
  };
  return {
    names: [...heard.keys()],
    opened,
    push: async (read: () => unknown) => {
      await wake("push", { data: { json: read } });
      return shown.at(-1);
    },
    touch: async (data: object) => {
      let closed = false;
      await wake("notificationclick", {
        notification: {
          close: () => {
            closed = true;
          },
          data,
        },
      });
      return closed;
    },
  };
}

const HOME = "https://a.example/team/";
const note = {
  again: true,
  body: "You were mentioned.",
  conversationId: "c 1",
  tag: "mention:c 1",
  title: "Pomar",
};

describe("a notice", () => {
  it("shows what it brings, and leads nowhere by itself", async () => {
    const one = worker(HOME);
    // Nothing of the page goes through it.
    expect(one.names).not.toContain("fetch");
    const shown = await one.push(() => ({ ...note, threadId: "m/1" }));
    expect(plain(shown)).toStrictEqual({
      options: {
        body: note.body,
        data: { conversationId: "c 1", threadId: "m/1" },
        icon: `${HOME}brand/icon.png`,
        renotify: true,
        tag: note.tag,
      },
      title: "Pomar",
    });
  });

  it.each<[string, () => unknown]>([
    [
      "not JSON",
      () => {
        throw new SyntaxError("not JSON");
      },
    ],
    ["nothing", () => null],
    ["a number", () => 7],
    ["other shapes", () => ({ again: true, body: 4, title: {} })],
  ])("shows something whatever arrives: %s", async (_, read) => {
    // To name it again without a tag is refused by the browser.
    await expect(worker(HOME).push(read)).resolves.toMatchObject({
      options: { renotify: false },
      title: "a.example",
    });
  });
});

describe("a touch", () => {
  it("opens the conversation, and its thread, where the app is", async () => {
    const one = worker(HOME, [
      { focused: false, told: [], url: "https://a.example/other/" },
    ]);
    await expect(
      one.touch({ conversationId: "c 1", threadId: "m/1" })
    ).resolves.toBeTruthy();
    await one.touch({ conversationId: "c-2", threadId: "" });
    await one.touch({});
    expect(one.opened).toStrictEqual([
      `${HOME}#/c/c%201/t/m%2F1`,
      `${HOME}#/c/c-2`,
      HOME,
    ]);
  });

  it("brings back the page already open", async () => {
    const tab: Tab = { focused: false, told: [], url: `${HOME}#/settings` };
    const one = worker(HOME, [tab]);
    await one.touch({ conversationId: "c-1", threadId: "" });
    expect(tab).toMatchObject({
      focused: true,
      told: [{ openPush: { conversationId: "c-1", threadId: "" } }],
    });
    expect(one.opened).toStrictEqual([]);
  });

  it("opens another when that one doesn't come forward", async () => {
    const tab: Tab = { focused: false, told: [], url: HOME };
    const one = worker(HOME, [tab], false);
    await one.touch({ conversationId: "c-1", threadId: "" });
    expect(one.opened).toStrictEqual([`${HOME}#/c/c-1`]);
  });
});

describe("its address", () => {
  it("answers anyone, and says nothing of the installation", async () => {
    const http = createServer((req, res) => {
      if (!servePushWorker(req, res, req.url ?? "")) {
        res.writeHead(418).end();
      }
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    // oxlint-disable-next-line no-unsafe-type-assertion -- it listens on a port, never on a pipe
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const got = await fetch(`${base}/sw.js`);
    const head = await fetch(`${base}/sw.js`, { method: "HEAD" });
    const post = await fetch(`${base}/sw.js`, { method: "POST" });
    const other = await fetch(`${base}/sw.js/x`);
    const text = await got.text();
    http.closeAllConnections();
    http.close();
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toContain("text/javascript");
    expect(got.headers.get("cache-control")).toBe("no-cache");
    expect(got.headers.get("x-content-type-options")).toBe("nosniff");
    expect(text).toBe(PUSH_WORKER);
    expect([head.status, post.status, other.status]).toStrictEqual([
      200, 418, 418,
    ]);
  });
});
