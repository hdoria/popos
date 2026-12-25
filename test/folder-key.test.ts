// A server that moved from the root of an address into a folder of it (src/server/folder-key.ts): the key each
// browser got before is changed as it opens the page, nobody is signed out on the way, and what answers at the
// root is left with nothing that opens. The browser here keeps cookies as real ones do; the database is a Map
// (on PostgreSQL: test/postgres-folder-key.test.ts and test/postgres-web-server.test.ts).
import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { deviceIdOf } from "../src/core/postgres/devices";
import {
  changeFolderKey,
  folderKeyCookies,
  folderSecret,
} from "../src/server/folder-key";
import type { FolderKeys } from "../src/server/folder-key";
import { heldKey } from "../src/server/key-cookie";
import { cookieFor } from "../src/server/pair-http";

const newKey = (): string => `p_${randomBytes(32).toString("base64url")}`;
const HTTPS = { "x-forwarded-proto": "https" };

interface Cookie {
  name: string;
  path: string;
  value: string;
}

// A browser's cookies for one host: one per name and folder, the longest folder's first.
class Browser {
  cookies: Cookie[] = [];

  keep(lines: string[]): void {
    for (const line of lines) {
      const [pair = "", ...rest] = line.split("; ");
      const [name = "", value = ""] = pair.split("=");
      const path =
        rest.find((one) => one.startsWith("Path="))?.slice("Path=".length) ??
        "/";
      this.cookies = this.cookies.filter(
        (one) => one.name !== name || one.path !== path
      );
      if (!rest.includes("Max-Age=0")) {
        this.cookies.push({ name, path, value });
      }
    }
  }

  at(path: string): { headers: Record<string, string> } {
    const sent = this.cookies
      .filter((one) => path.startsWith(one.path))
      .toSorted((a, b) => b.path.length - a.path.length)
      .map(({ name, value }) => `${name}=${value}`);
    return {
      headers:
        sent.length === 0 ? HTTPS : { ...HTTPS, cookie: sent.join("; ") },
    };
  }
}

// The keys of an installation, by the person each one opens it for.
let people: Map<string, string>;
let ended: Set<string>;
let closed: string[];
let failures: unknown[];
let keys: FolderKeys;
let browser: Browser;

const keyOf = (device: unknown): string | undefined =>
  [...people.keys()].find((key) => deviceIdOf(key) === device);

beforeEach(() => {
  people = new Map();
  ended = new Set();
  closed = [];
  failures = [];
  browser = new Browser();
  keys = {
    base: "/os/",
    closeDevice: (personId, device) => {
      closed.push(`${personId} ${device}`);
    },
    devices: {
      remove: async (personId, device) => {
        await Promise.resolve();
        const key = keyOf(device);
        if (key === undefined || people.get(key) !== personId) {
          return false;
        }
        people.delete(key);
        ended.add(key);
        return true;
      },
    },
    failed: (error) => {
      failures.push(error);
    },
    renew: async (key, next) => {
      await Promise.resolve();
      const person = people.get(key);
      if (person === undefined || ended.has(next)) {
        return false;
      }
      people.set(next, person);
      return true;
    },
    secret: folderSecret(randomBytes(32), "installation-1"),
    whose: async (key) => {
      await Promise.resolve();
      const id = people.get(key);
      if (id === undefined) {
        return ended.has(key) ? "ended" : undefined;
      }
      return { id };
    },
  };
});

const signedInAs = (path = "/os/"): string | undefined =>
  people.get(heldKey(browser.at(path), keys.base) ?? "");
// One request for the page or its bridge. `lost`: the answer never arrives.
const ask = async (lost = false): Promise<string[]> => {
  const cookies = await folderKeyCookies(keys, browser.at("/os/"));
  if (!lost) {
    browser.keep(cookies);
  }
  return cookies;
};
// The page, its bridge and the events.
const open = async (): Promise<void> => {
  for (let request = 0; request < 3; request += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, as the page asks
    await ask();
    expect(signedInAs()).toBe("ana");
  }
};
const signIn = (path: string, person = "ana"): string => {
  const key = newKey();
  people.set(key, person);
  browser.keep([`tucano=${key}; HttpOnly; SameSite=Lax; Path=${path}`]);
  return key;
};

describe("a browser that signed in before the server moved into a folder", () => {
  it("changes its key on one opening, and the root is sent nothing any more", async () => {
    const old = signIn("/");
    expect(browser.at("/").headers.cookie).toBe(`tucano=${old}`);
    await open();
    expect(people.has(old)).toBeFalsy();
    expect(closed).toStrictEqual([`ana ${deviceIdOf(old)}`]);
    expect(browser.at("/").headers.cookie).toBeUndefined();
    expect(browser.cookies).toStrictEqual([
      { name: "tucano-folder", path: "/os/", value: [...people.keys()][0] },
    ]);
    // Nothing more to do from here on.
    await expect(ask()).resolves.toStrictEqual([]);
  });

  it("stays in when an answer is lost on the way, with one device in the end", async () => {
    const old = signIn("/");
    for (const wait of ["the page", "the bridge", "the events"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await ask(true);
      expect([wait, signedInAs()]).toStrictEqual([wait, "ana"]);
      // oxlint-disable-next-line no-await-in-loop -- the same
      await ask();
      expect([wait, signedInAs()]).toStrictEqual([wait, "ana"]);
    }
    expect(people.has(old)).toBeFalsy();
    expect(people.size).toBe(1);
    expect(browser.at("/").headers.cookie).toBeUndefined();
  });

  it("gets the same key in two tabs at once", async () => {
    signIn("/");
    await ask();
    const [one, two] = await Promise.all([
      folderKeyCookies(keys, browser.at("/os/")),
      folderKeyCookies(keys, browser.at("/os/")),
    ]);
    expect(one).toStrictEqual(two);
    expect(people.size).toBe(2);
  });

  it("isn't signed out by another tab's page that arrives after all is done", async () => {
    signIn("/");
    const late = await folderKeyCookies(keys, browser.at("/os/"));
    await open();
    const now = browser.cookies;
    browser.keep(late);
    expect(signedInAs()).toBe("ana");
    await ask();
    expect(browser.cookies).toStrictEqual(now);
    expect(people.size).toBe(1);
  });

  it("ends the old key too when the person signs in again in the folder", async () => {
    const old = signIn("/", "bia");
    const key = newKey();
    people.set(key, "ana");
    browser.keep([cookieFor({ headers: HTTPS }, key, "/os/")]);
    await ask();
    expect(people.has(old)).toBeFalsy();
    expect(people.has(key)).toBeTruthy();
    expect(signedInAs()).toBe("ana");
    expect(browser.at("/").headers.cookie).toBeUndefined();
  });

  it("drops an old key that ended on the way, as when its person was suspended", async () => {
    const old = signIn("/");
    await ask();
    await ask();
    for (const key of people.keys()) {
      ended.add(key);
    }
    people.clear();
    expect(signedInAs()).toBeUndefined();
    const again = newKey();
    people.set(again, "ana");
    browser.keep([cookieFor({ headers: HTTPS }, again, "/os/")]);
    await ask();
    expect(ended.has(old)).toBeTruthy();
    expect(closed).toStrictEqual([]);
    expect(browser.at("/").headers.cookie).toBeUndefined();
  });
});

describe("a key that was never at the root", () => {
  // As the page on an iPhone's Home Screen, which starts with a copy of Safari's cookies.
  it("only gets the folder's name, and goes on in every browser that has it", async () => {
    const old = signIn("/os/");
    const copy = new Browser();
    copy.cookies = [...browser.cookies];
    await open();
    expect(browser.cookies).toStrictEqual([
      { name: "tucano-folder", path: "/os/", value: old },
    ]);
    browser = copy;
    await open();
    expect([...people.keys()]).toStrictEqual([old]);
    expect(closed).toStrictEqual([]);
  });

  it("stays when one of the same installation at the root ends", async () => {
    const before = signIn("/");
    const inFolder = signIn("/os/");
    await open();
    expect([...people.keys()]).toStrictEqual([inFolder]);
    expect(ended.has(before)).toBeTruthy();
    expect(browser.at("/").headers.cookie).toBeUndefined();
  });

  it("isn't changed on another address of the same server, which never sends the folder's cookie", async () => {
    const old = signIn("/");
    for (let opening = 0; opening < 3; opening += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      browser.keep(await folderKeyCookies(keys, browser.at("/")));
    }
    expect([...people.keys()]).toStrictEqual([old]);
    expect(browser.at("/").headers.cookie).toBe(`tucano=${old}`);
  });
});

// How many times a request set cookies.
const cookiesOf = async (path: string, method = "GET"): Promise<number> => {
  const set = vi.fn<(name: string, value: unknown) => ServerResponse>();
  const req = { ...browser.at("/os/"), method };
  await changeFolderKey(keys, req, { setHeader: set }, path);
  return set.mock.calls.length;
};

describe("the requests that change a key", () => {
  it("are the page, its bridge and the events, when a browser opens them", async () => {
    signIn("/");
    await expect(cookiesOf("/")).resolves.toBe(1);
    await expect(cookiesOf("/tucano-web.js")).resolves.toBe(1);
    await expect(cookiesOf("/events")).resolves.toBe(1);
    await expect(cookiesOf("/", "HEAD")).resolves.toBe(0);
    await expect(cookiesOf("/rpc", "POST")).resolves.toBe(0);
    await expect(cookiesOf("/session")).resolves.toBe(0);
  });

  it("open the page all the same when the change fails", async () => {
    const old = signIn("/");
    await ask();
    const down = new Error("the database is down");
    keys = {
      ...keys,
      renew: async () => {
        await Promise.resolve();
        throw down;
      },
    };
    await expect(cookiesOf("/")).resolves.toBe(0);
    expect(failures).toStrictEqual([down]);
    expect(people.has(old)).toBeTruthy();
  });
});

describe("what isn't this server's to change", () => {
  it("another Tucano's key at the root stays, with or without one of ours", async () => {
    const theirs = newKey();
    browser.keep([`tucano=${theirs}; Path=/`]);
    const ours = signIn("/os/");
    await open();
    expect([...people.keys()]).toStrictEqual([ours]);
    expect(browser.at("/").headers.cookie).toBe(`tucano=${theirs}`);
    await expect(ask()).resolves.toStrictEqual([]);
    expect(closed).toStrictEqual([]);
  });

  it("another Tucano's key at the root stays when an old one of ours in the folder ended", async () => {
    const theirs = newKey();
    browser.keep([`tucano=${theirs}; Path=/`]);
    const old = signIn("/os/");
    await keys.devices.remove("ana", deviceIdOf(old));
    const again = newKey();
    people.set(again, "ana");
    browser.keep([cookieFor({ headers: HTTPS }, again, "/os/")]);
    await open();
    expect(browser.cookies).toStrictEqual([
      { name: "tucano", path: "/", value: theirs },
      { name: "tucano-folder", path: "/os/", value: again },
    ]);
  });

  it("nothing changes at the root", async () => {
    const old = signIn("/");
    keys = { ...keys, base: "/" };
    await expect(
      folderKeyCookies(keys, browser.at("/"))
    ).resolves.toStrictEqual([]);
    expect(heldKey(browser.at("/"), "/")).toBe(old);
  });

  it("a new key disconnected since is not brought back by the old one, which ends too", async () => {
    signIn("/");
    await ask();
    await ask(true);
    const next = [...people.keys()][1]!;
    await keys.devices.remove("ana", deviceIdOf(next));
    await ask();
    expect(people.size).toBe(0);
    expect(browser.at("/").headers.cookie).toBeUndefined();
  });
});
