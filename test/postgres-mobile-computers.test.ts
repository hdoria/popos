// The agents' computer as the Android app asks for it: its own Store and Link,
// against the built server and a real PostgreSQL. A Link of the tests' own takes
// params this one leaves out, so only this sees whether the two understand each
// other. The iPhone's Store sends the same. The computer's link is the real one,
// and its boxes only objects (helpers/fake-box.ts). Needs `npm run build` and
// Docker: runs only with POSTGRES_PROOF=1.
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PostgresComputers } from "../src/core/postgres/computers";
import { PostgresPeople } from "../src/core/postgres/people";
import { Runners } from "../src/core/runners/runners.ts";
import { serve } from "../src/runner/serve.ts";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { FakeBox } from "./helpers/fake-box";
import { withoutFirstSetup } from "./helpers/first-setup";
import { phoneApp } from "./helpers/phone-app";
import type { PhoneAgent, PhoneApp, PhoneStore } from "./helpers/phone-app";

const SOON = { interval: 50, timeout: 20_000 };
const LIA = "lia";

const lia = (store: PhoneStore): PhoneAgent => {
  const found = store.agent(LIA);
  if (found === null) {
    throw new Error("the phone has no Lia");
  }
  return found;
};

describe.skipIf(!builtServerReady)("the agents' computer on a phone", () => {
  let app: PhoneApp;
  let server: BuiltServer;
  let ownerId = "";
  let owner: PhoneStore;
  let link: Promise<void> | undefined;
  const stop = new AbortController();
  const phones: PhoneStore[] = [];

  /** The app opened on one more phone, with this person's key. */
  const open = async (key: string): Promise<PhoneStore> => {
    const store = new app.Store(
      { id: randomUUID(), origin: server.url, pin: null },
      key
    );
    phones.push(store);
    store.start();
    await vi.waitFor(() => {
      expect(store.phase).toBe("live");
    }, SOON);
    return store;
  };

  /** Someone new here, on their phone. */
  const phone = async (
    name: string,
    role: "admin" | "member"
  ): Promise<{ id: string; store: PhoneStore }> => {
    const people = new PostgresPeople(server.admin);
    const invite = await people.createInvite({ id: ownerId }, { role });
    const joined = await people.join(invite.code, name);
    if ("error" in joined) {
      throw new Error(joined.error);
    }
    return { id: joined.person.id, store: await open(joined.key) };
  };

  beforeAll(async () => {
    app = await phoneApp();
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await withoutFirstSetup(server.admin);
    await server.admin.query(
      "INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ($1, 'Lia', 'lia', 1, 1)",
      [LIA]
    );
    const { rows } = await server.admin.query<{ id: string }>(
      "SELECT id FROM people WHERE role = 'owner'"
    );
    ownerId = rows[0]?.id ?? "";
    await server.start({});
    const people = new PostgresPeople(server.admin);
    const mine = await people.deviceKey(ownerId, "phone");
    owner = await open(mine?.key ?? "");
    await owner.computers.read();
  }, 300_000);

  afterAll(async () => {
    for (const store of phones) {
      store.stop();
    }
    stop.abort();
    await link;
    await server?.clean();
  }, 120_000);

  it("is read, given and taken, and another phone hears of it", async () => {
    const one = owner;
    const { store: other } = await phone("Bia", "admin");
    await other.computers.read();
    expect(one.managesComputers).toBeTruthy();
    expect(one.computers.view).toMatchObject({ agents: [], runners: [] });
    expect(one.computers.lost).toBeFalsy();

    await expect(one.allowComputer(LIA, true)).resolves.toBeTruthy();
    expect(one.computers.standing(lia(one))).toBe("off");
    await vi.waitFor(() => {
      expect(other.computers.allows(LIA)).toBeTruthy();
    }, SOON);

    const { key } = await new PostgresComputers(server.admin, {
      runners: new Runners(),
      server: server.url,
    }).add(ownerId, "Principal");
    link = serve({
      boxes: [new FakeBox("1"), new FakeBox("2")],
      key,
      say: () => {},
      signal: stop.signal,
      url: new URL(server.url),
    });
    // Nothing asked again: the server says it came.
    await vi.waitFor(() => {
      expect(other.computers.standing(lia(other))).toBe("ready");
    }, SOON);
    expect(other.computers.view?.runners).toMatchObject([
      { name: "Principal", ready: 2, standing: "on" },
    ]);

    await expect(other.allowComputer(LIA, false)).resolves.toBeTruthy();
    await vi.waitFor(() => {
      expect(one.computers.allows(LIA)).toBeFalsy();
    }, SOON);
    expect([one.problem, other.problem]).toStrictEqual([null, null]);
  }, 60_000);

  it("is refused to whoever may not, who sees only what they may use", async () => {
    const { id, store: member } = await phone("Caio", "member");
    await expect(owner.allowComputer(LIA, true)).resolves.toBeTruthy();
    await member.computers.read();
    expect(member.managesComputers).toBeFalsy();
    expect(member.computers.view).toBeNull();
    expect(member.computers.standing(lia(member))).toBeNull();
    // The app sends nothing, and the server would take nothing.
    await expect(member.allowComputer(LIA, false)).resolves.toBeFalsy();
    await expect(
      member.request("setComputerAccess", { agentId: LIA, allowed: false })
    ).rejects.toMatchObject({ offline: false });
    await expect(member.request("agentComputers")).rejects.toMatchObject({
      offline: false,
    });
    await owner.computers.read();
    expect(owner.computers.allows(LIA)).toBeTruthy();

    // With the permission, they hear of it as it comes.
    await owner.request("saveRole", {
      name: "Analistas",
      permissions: ["use_computers"],
    });
    const { rows } = await server.admin.query<{ id: string }>(
      "SELECT id FROM roles WHERE name = 'Analistas'"
    );
    const add = rows.map((role) => role.id);
    await owner.request("setPersonRoles", { add, id, remove: [] });
    await vi.waitFor(() => {
      expect(member.computers.standing(lia(member))).toBe("ready");
    }, SOON);
    await expect(owner.allowComputer(LIA, false)).resolves.toBeTruthy();
    await vi.waitFor(() => {
      expect(member.computers.standing(lia(member))).toBeNull();
    }, SOON);
  }, 60_000);

  it("goes from the phone of an administrator who no longer is one", async () => {
    const { id, store: was } = await phone("Davi", "admin");
    await was.computers.read();
    expect(was.computers.view).not.toBeNull();
    await owner.request("setRole", { id, role: "member" });
    await vi.waitFor(() => {
      expect(was.managesComputers).toBeFalsy();
    }, SOON);
    expect(was.computers.view).toBeNull();
    await expect(was.allowComputer(LIA, false)).resolves.toBeFalsy();
  }, 60_000);
});
