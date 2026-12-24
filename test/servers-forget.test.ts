// Forgetting a server in the desktop app (src/main/servers.ts): this computer's
// key ends on the server too, and whoever forgets one that doesn't confirm it
// hears so.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { L } from "../src/shared/lang";

const ELECTRON = "electron";
const { cleared, clearing, showMessageBox, signOut } = vi.hoisted(() => ({
  cleared: [] as string[],
  clearing: vi.fn<() => Promise<void>>(),
  showMessageBox: vi.fn<
    (options: { detail: string; message: string }) => Promise<{
      response: number;
    }>
  >(),
  signOut: vi.fn<(origin: string, key: string) => Promise<boolean>>(),
}));
vi.mock(import("../src/main/sign-out"), () => ({ signOut }));
// Only what forgetting uses: anything else of Electron fails the test.
vi.doMock(ELECTRON, () => ({
  dialog: { showMessageBox },
  session: {
    fromPartition: (partition: string) => ({
      clearStorageData: async () => {
        await clearing();
        cleared.push(partition);
      },
    }),
  },
}));

const { Servers } = await import("../src/main/servers");

const ORIGIN = "https://acme.example.com";
const saved = {
  id: "s1",
  open: false,
  origin: ORIGIN,
  token: "sealed:first-key",
};
const other = { ...saved, id: "s2", origin: "https://other.example.com" };
let dir = "";

const file = (): string => path.join(dir, "servers.json");
const kept = (): unknown => JSON.parse(readFileSync(file(), "utf-8"));
const messages = (): string[] =>
  showMessageBox.mock.calls.map(([options]) => options.message);
const details = (): string[] =>
  showMessageBox.mock.calls.map(([options]) => options.detail);
const inDoubt = (): string =>
  L("main.servers.didntConfirmTheSignOut", { serverName: "acme.example.com" });

const servers = (
  unseal = (sealed: string): string | null => sealed.replace("sealed:", "")
) =>
  new Servers({
    changed: vi.fn<() => void>(),
    dataDir: () => dir,
    seal: (text) => `sealed:${text}`,
    showLocal: vi.fn<() => void>(),
    unseal,
    window: () => null,
  });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "popos-forget-"));
  writeFileSync(file(), JSON.stringify([saved, other]));
  cleared.length = 0;
  clearing.mockReset().mockResolvedValue();
  showMessageBox.mockReset().mockResolvedValue({ response: 0 });
  signOut.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  rmSync(dir, { force: true, recursive: true });
});

describe("forgetting a server", () => {
  it("ends this computer's key there, and forgets it here", async () => {
    await expect(servers().forget("s1", true)).resolves.toBeTruthy();
    expect(signOut.mock.calls).toStrictEqual([[ORIGIN, "first-key"]]);
    expect(cleared).toStrictEqual(["persist:server-s1"]);
    expect(kept()).toStrictEqual([other]);
    // The question, and nothing after it.
    expect(details()).toStrictEqual([
      L("main.servers.thisComputerSignsOutThere"),
    ]);
  });

  it("does nothing when the person says no, or for a server it doesn't have", async () => {
    showMessageBox.mockResolvedValue({ response: 1 });
    await expect(servers().forget("s1", true)).resolves.toBeFalsy();
    await expect(servers().forget("s3", true)).resolves.toBeFalsy();
    expect(signOut).not.toHaveBeenCalled();
    expect(cleared).toStrictEqual([]);
    expect(kept()).toStrictEqual([saved, other]);
  });

  it("keeps the entry until the server answers, and says when it didn't confirm", async () => {
    let answer: (isEnded: boolean) => void = vi.fn<() => void>();
    signOut.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      })
    );
    const list = servers();
    const forgetting = list.forget("s1", false);
    // An app closed now still has it, to forget again.
    expect(signOut).toHaveBeenCalledOnce();
    expect(kept()).toStrictEqual([saved, other]);
    // Meanwhile it neither opens nor is forgotten twice.
    await list.show("s1");
    await expect(list.forget("s1", false)).resolves.toBeFalsy();
    expect(kept()).toStrictEqual([saved, other]);
    expect(cleared).toStrictEqual([]);
    answer(false);
    await expect(forgetting).resolves.toBeTruthy();
    expect(kept()).toStrictEqual([other]);
    expect(signOut).toHaveBeenCalledOnce();
    expect(messages()).toStrictEqual([inDoubt()]);
  });

  it("keeps the new access of whoever connects again meanwhile", async () => {
    let answer: (isEnded: boolean) => void = vi.fn<() => void>();
    signOut.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      })
    );
    const list = servers();
    vi.spyOn(list, "show").mockResolvedValue();
    const forgetting = list.forget("s1", false);
    const pairing = list.keep(ORIGIN, "new-key");
    answer(true);
    await expect(forgetting).resolves.toBeTruthy();
    await expect(pairing).resolves.toBe("paired");
    expect(signOut.mock.calls).toStrictEqual([[ORIGIN, "first-key"]]);
    expect(kept()).toMatchObject([
      other,
      { open: true, origin: ORIGIN, token: "sealed:new-key" },
    ]);
  });

  it("keeps it too when the forget fails", async () => {
    clearing.mockRejectedValue(new Error("no disk"));
    const list = servers();
    vi.spyOn(list, "show").mockResolvedValue();
    const forgetting = list.forget("s1", false);
    const pairing = list.keep(ORIGIN, "new-key");
    await expect(forgetting).resolves.toBeFalsy();
    await expect(pairing).resolves.toBe("paired");
    expect(kept()).toMatchObject([
      other,
      { open: true, origin: ORIGIN, token: "sealed:new-key" },
    ]);
  });

  it.each<[string, () => void]>([
    [
      "its storage can't be cleared",
      () => {
        clearing.mockRejectedValue(new Error("no disk"));
      },
    ],
    [
      "the list can't be saved",
      () => {
        // What it is written to before it takes the list's place.
        mkdirSync(`${file()}.tmp`);
      },
    ],
  ])(
    "says so from the menu when %s, and keeps the server",
    async (_why, fail) => {
      fail();
      const [submenu] = servers()
        .menu(() => "")
        .flatMap(({ submenu: items }) => (Array.isArray(items) ? [items] : []));
      Reflect.apply(submenu?.[0]?.click ?? expect.unreachable, undefined, []);
      await vi.waitFor(() => {
        expect(messages()).toHaveLength(2);
      });
      expect(messages()[1]).toBe(
        L("main.servers.couldntForget", { serverName: "acme.example.com" })
      );
      expect(details()[1]).toBe(L("main.servers.stillInTheList"));
      expect(kept()).toStrictEqual([saved, other]);
    }
  );

  it("leaves a key that came ready-made in a link as it is on the server", async () => {
    writeFileSync(file(), JSON.stringify([{ ...saved, given: true }, other]));
    await expect(servers().forget("s1", true)).resolves.toBeTruthy();
    expect(signOut).not.toHaveBeenCalled();
    expect(kept()).toStrictEqual([other]);
    expect(details()).toStrictEqual([
      L("main.servers.onlyThisComputerForgetsThe"),
    ]);
  });

  it("says so too when the saved key can't be opened here", async () => {
    await expect(servers(() => null).forget("s1", false)).resolves.toBeTruthy();
    expect(signOut).not.toHaveBeenCalled();
    expect(kept()).toStrictEqual([other]);
    expect(messages()).toStrictEqual([inDoubt()]);
  });

  it("ends the key the page has now, when it signed in again meanwhile", async () => {
    const list = servers();
    showMessageBox.mockImplementation(async () => {
      writeFileSync(
        file(),
        JSON.stringify([{ ...saved, token: "sealed:new-key" }, other])
      );
      return { response: 0 };
    });
    await expect(list.forget("s1", true)).resolves.toBeTruthy();
    expect(signOut.mock.calls).toStrictEqual([[ORIGIN, "new-key"]]);
  });
});
