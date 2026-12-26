// The skills as the Android app writes them: its own Store and Link, against
// the built server and a real PostgreSQL. What the server keeps of a form (its
// name, its spaces) and when it refuses one are only known here, and the app
// decides by them whether a lost save is there. The iPhone's core is the same.
// Needs `npm run build` and Docker: runs only with POSTGRES_PROOF=1.
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PostgresPeople } from "../src/core/postgres/people";
import { RECOMMENDED_SKILL_BODY_LENGTH } from "../src/shared/skills";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { withoutFirstSetup } from "./helpers/first-setup";
import { phoneApp } from "./helpers/phone-app";
import type { PhoneApp, PhoneSkill, PhoneStore } from "./helpers/phone-app";

const SOON = { interval: 50, timeout: 20_000 };

const named = (store: PhoneStore, name: string): PhoneSkill => {
  const found = store.library.active.find((skill) => skill.name === name);
  if (found === undefined) {
    throw new Error(`the phone has no ${name}`);
  }
  return found;
};

/** A new skill, written on this phone. */
const write = async (store: PhoneStore, name: string): Promise<PhoneSkill> => {
  const desk = store.skillDesk(null);
  desk.edit((form) =>
    form.with({ body: "# Steps", description: "When testing", name })
  );
  await expect(desk.save()).resolves.toBeTruthy();
  return named(store, name);
};

/** The next save on this phone reaches the server, and its answer doesn't come back. */
const loseNextAnswer = (store: PhoneStore): void => {
  const { request } = store;
  store.request = async (method, params) => {
    const answer = await request.call(store, method, params);
    if (method !== "saveSkill") {
      return answer;
    }
    store.request = request;
    throw Object.assign(new Error("the line fell"), { offline: true });
  };
};

describe.skipIf(!builtServerReady)("the skills on a phone", () => {
  let app: PhoneApp;
  let server: BuiltServer;
  let owner: PhoneStore;
  let other: PhoneStore;
  const phones: PhoneStore[] = [];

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

  const kept = async (name: string) => {
    const { rows } = await server.admin.query<{ body: string }>(
      "SELECT body FROM skills WHERE name = $1",
      [name]
    );
    return rows.map((row) => row.body);
  };

  beforeAll(async () => {
    app = await phoneApp();
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await withoutFirstSetup(server.admin);
    const { rows } = await server.admin.query<{ id: string }>(
      "SELECT id FROM people WHERE role = 'owner'"
    );
    const id = rows[0]?.id ?? "";
    await server.start({});
    const people = new PostgresPeople(server.admin);
    const mine = await people.deviceKey(id, "phone");
    owner = await open(mine?.key ?? "");
    const invite = await people.createInvite({ id }, { role: "admin" });
    const joined = await people.join(invite.code, "Bia");
    if ("error" in joined) {
      throw new Error(joined.error);
    }
    other = await open(joined.key);
  }, 300_000);

  afterAll(async () => {
    for (const store of phones) {
      store.stop();
    }
    await server?.clean();
  }, 120_000);

  it("are refused over an older version, and saved over it only when the person chooses to", async () => {
    await write(owner, "core-tests");
    await vi.waitFor(() => named(other, "core-tests"), SOON);
    const mine = owner.skillDesk(named(owner, "core-tests"));
    const theirs = other.skillDesk(named(other, "core-tests"));
    theirs.edit((form) => form.with({ body: "# Theirs" }));
    await expect(theirs.save()).resolves.toBeTruthy();

    mine.edit((form) => form.with({ body: "# Mine" }));
    await expect(mine.save()).resolves.toBeFalsy();
    expect(mine.notice).toMatchObject({
      kind: "changed",
      now: { body: "# Theirs" },
    });
    await expect(mine.save()).resolves.toBeFalsy();
    expect(mine.form.body).toBe("# Mine");
    await expect(kept("core-tests")).resolves.toStrictEqual(["# Theirs"]);

    await expect(mine.saveOver()).resolves.toBeTruthy();
    await expect(kept("core-tests")).resolves.toStrictEqual(["# Mine"]);
    expect(named(owner, "core-tests").body).toBe("# Mine");
    // What was gone over stays in the history.
    const versions = await owner.skillVersions(named(owner, "core-tests").id);
    expect(versions.map((version) => version.body)).toStrictEqual([
      "# Theirs",
      "# Steps",
    ]);
    // Closed at once, and the next change goes over the revision it just made.
    const next = owner.skillDesk(named(owner, "core-tests"));
    next.edit((form) => form.with({ body: "# Next" }));
    await expect(next.save()).resolves.toBeTruthy();
  }, 60_000);

  it("whose answer was lost are found there, and nothing is made twice", async () => {
    const desk = owner.skillDesk(null);
    desk.edit((form) =>
      form.with({
        body: "\n# Passos\n",
        description: " Ao revisar  ",
        name: " Revisão do Código (v2)! E mais palavras do que cabem aqui ",
      })
    );
    loseNextAnswer(owner);
    await expect(desk.save()).resolves.toBeTruthy();
    const name = "revisao-do-codigo-v2-e-mais-palavras-do-";
    await expect(kept(name)).resolves.toStrictEqual(["# Passos"]);

    const edit = owner.skillDesk(named(owner, name));
    edit.edit((form) => form.with({ body: "# Outros passos\n" }));
    loseNextAnswer(owner);
    await expect(edit.save()).resolves.toBeTruthy();
    // Cut at 40 letters, the name had kept a dash that saving it again takes off.
    await expect(kept(name.slice(0, -1))).resolves.toStrictEqual([
      "# Outros passos",
    ]);
  }, 60_000);

  it("deleted while open are told apart from changed ones", async () => {
    await write(owner, "short-lived");
    await vi.waitFor(() => named(other, "short-lived"), SOON);
    const desk = other.skillDesk(named(other, "short-lived"));
    await expect(
      owner.removeSkill(named(owner, "short-lived"))
    ).resolves.toBeTruthy();
    await expect(desk.save()).resolves.toBeFalsy();
    expect(desk.notice).toStrictEqual({ kind: "gone" });
    expect(other.library.standing).toBe("here");
  }, 60_000);

  it("are noted as long from where the page notes them", () => {
    const desk = owner.skillDesk(null);
    desk.edit((form) =>
      form.with({ body: "a".repeat(RECOMMENDED_SKILL_BODY_LENGTH) })
    );
    expect(desk.form.excess).toBe(0);
    desk.edit((form) => form.with({ body: `${form.body}a` }));
    expect(desk.form.excess).toBe(1);
  });
});
