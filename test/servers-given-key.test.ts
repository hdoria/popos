// Whose key a paired server has (src/main/servers.ts): one made for this
// computer ends on the server when the server is forgotten, and one that came
// ready-made in a link, which other devices may use, doesn't.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ELECTRON = "electron";
const ORIGIN = "https://acme.example.com";

interface Cookie {
  domain: string;
  hostOnly: boolean;
  name: string;
  value: string;
}
type Changed = (
  event: unknown,
  cookie: Cookie,
  cause: string,
  isRemoved: boolean
) => void;

const { changes, signOut } = vi.hoisted(() => ({
  changes: [] as Changed[],
  signOut: vi.fn<(origin: string, key: string) => Promise<boolean>>(),
}));
vi.mock(import("../src/main/sign-out"), () => ({ signOut }));
vi.mock(import("../src/main/redeem"), async (original) => ({
  ...(await original()),
  redeemCode: async () => ({ key: "own-key" }),
}));
const nothing = vi.fn<() => void>();
// The page itself isn't what this is about: a view that holds nothing.
vi.doMock(ELECTRON, () => ({
  WebContentsView: class {
    setBounds = nothing;
    webContents = {
      close: nothing,
      focus: nothing,
      isDestroyed: () => false,
      loadURL: vi.fn<() => Promise<void>>().mockResolvedValue(),
      on: nothing,
      once: nothing,
      setWindowOpenHandler: nothing,
    };
  },
  dialog: { showMessageBox: nothing },
  session: {
    fromPartition: () => ({
      clearStorageData: nothing,
      cookies: {
        on: (_name: string, changed: Changed) => changes.push(changed),
        set: nothing,
      },
      setDevicePermissionHandler: nothing,
      setPermissionCheckHandler: nothing,
      setDisplayMediaRequestHandler: nothing,
      setPermissionRequestHandler: nothing,
    }),
  },
}));

const { Servers } = await import("../src/main/servers");

let dir = "";
let isSafe = true;
const file = (): string => path.join(dir, "servers.json");
const kept = (): unknown => JSON.parse(readFileSync(file(), "utf-8"));

const servers = () =>
  new Servers({
    changed: nothing,
    dataDir: () => dir,
    seal: (text) => (isSafe ? `sealed:${text}` : null),
    showLocal: nothing,
    unseal: (sealed) => sealed.replace("sealed:", ""),
    window: () => null,
  });

// Someone signs in again on the server's page: a new key, by cookie.
const signInAgain = (value: string): void => {
  for (const changed of changes) {
    changed(
      {},
      { domain: "acme.example.com", hostOnly: true, name: "tucano", value },
      "inserted",
      false
    );
  }
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "popos-given-"));
  writeFileSync(file(), "[]");
  isSafe = true;
  changes.length = 0;
  signOut.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  rmSync(dir, { force: true, recursive: true });
});

const url = encodeURIComponent(ORIGIN);
const withCode = `popos://connect?url=${url}&code=${"C".repeat(32)}`;
const withKey = `popos://connect?url=${url}&token=shared-key-of-ana`;

describe("the key of a paired server", () => {
  it("is this computer's own from a code, and ends with the server", async () => {
    const list = servers();
    await expect(list.pair(withCode, false)).resolves.toBe("paired");
    const id = list.list()[0]?.id ?? "";
    await expect(list.forget(id, false)).resolves.toBeTruthy();
    expect(signOut.mock.calls).toStrictEqual([[ORIGIN, "own-key"]]);
  });

  it("may be another device's too from a ready-made link, and stays there", async () => {
    const list = servers();
    await expect(list.pair(withKey, false)).resolves.toBe("paired");
    expect(kept()).toMatchObject([
      { given: true, token: "sealed:shared-key-of-ana" },
    ]);
    const id = list.list()[0]?.id ?? "";
    await expect(list.forget(id, false)).resolves.toBeTruthy();
    expect(signOut).not.toHaveBeenCalled();
    expect(kept()).toStrictEqual([]);
  });

  it("is its own again after signing in on the page, or pairing with a code", async () => {
    const list = servers();
    await list.pair(withKey, false);
    signInAgain("page-key");
    expect(list.list()[0]?.token).toBe("sealed:page-key");
    expect(list.list()[0]?.given).toBeUndefined();
    await list.pair(withKey, false);
    expect(list.list()[0]?.given).toBeTruthy();
    await list.pair(withCode, false);
    expect(list.list()[0]?.given).toBeUndefined();
  });

  it("keeps the ready-made one when the new one can't be kept safely", async () => {
    const list = servers();
    await list.pair(withKey, false);
    isSafe = false;
    signInAgain("page-key");
    expect(kept()).toMatchObject([
      { given: true, token: "sealed:shared-key-of-ana" },
    ]);
  });
});
