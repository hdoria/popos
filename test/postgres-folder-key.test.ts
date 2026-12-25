// The same device under another key (src/core/postgres/device-keys.ts renewKey), against a real database: what it
// is told of and the browser it is go with it, both keys open until one is disconnected, and a key that was
// disconnected never comes back this way. These tests start real PostgreSQL servers in Docker, so they run only
// with POSTGRES_PROOF=1, as the PostgreSQL proof workflow does.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashSecret, newKey } from "../src/core/people-rules";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { renewKey } from "../src/core/postgres/device-keys";
import { deviceIdOf, PostgresDevices } from "../src/core/postgres/devices";
import { PostgresPeople } from "../src/core/postgres/people";
import {
  cleanProof,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  startInstallation,
} from "./helpers/postgres-proof";

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a device's key changed for another, on PostgreSQL",
  () => {
    let root = "";
    let pool: Pool;
    let people: PostgresPeople;
    let admin: PostgresAdministration;
    let devices: PostgresDevices;
    let count = 0;

    // Someone new, with the key that the invite's browser got.
    const newcomer = async (): Promise<{ id: string; key: string }> => {
      count += 1;
      const { code } = await admin.createInvite(FIXTURE.owner, {
        role: "member",
      });
      const out = await people.join(code, `Pessoa Ficticia ${count}`);
      if ("error" in out) {
        throw new Error(out.error);
      }
      return { id: out.person.id, key: out.key };
    };
    const opens = async (key: string): Promise<string | undefined> => {
      const person = await people.authenticate(key);
      return person?.id;
    };

    beforeAll(async () => {
      root = path.join(
        mkdtempSync(path.join(tmpdir(), "pg-folder-key-")),
        "proof"
      );
      mkdirSync(root);
      await prepareProof(root);
      const [alpha] = loadProof(root);
      pool = await startInstallation(alpha!);
      people = new PostgresPeople(pool);
      admin = new PostgresAdministration(pool);
      devices = new PostgresDevices(pool);
    }, 300_000);

    afterAll(async () => {
      await pool.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("is the same device, with its notices and its browser, and both keys open until one is disconnected", async () => {
      const ana = await newcomer();
      const next = newKey();
      const hashes = { next: hashSecret(next), old: hashSecret(ana.key) };
      await pool.query(
        `INSERT INTO push_devices (key_hash, level, lang, endpoint, p256dh, auth, at)
         VALUES ($1, 'mine', 'pt', 'https://push.example/ana', 'p', 'a', 1)`,
        [hashes.old]
      );
      await pool.query(
        "INSERT INTO known_browsers (id, person_id, key_hash, created_at) VALUES ('browser-ana', $1, $2, 1)",
        [ana.id, hashes.old]
      );
      const [before] = await devices.list(ana.id);
      // Twice at once, as two tabs ask.
      await expect(
        Promise.all([
          renewKey(pool, ana.key, next),
          renewKey(pool, ana.key, next),
        ])
      ).resolves.toStrictEqual([true, true]);
      const both = await devices.list(ana.id);
      expect(new Set(both.map(({ id }) => id))).toStrictEqual(
        new Set([deviceIdOf(ana.key), deviceIdOf(next)])
      );
      expect(both).toHaveLength(2);
      for (const { createdAt, label } of both) {
        expect({ createdAt, label }).toStrictEqual({
          createdAt: before?.createdAt,
          label: before?.label,
        });
      }
      await expect(opens(ana.key)).resolves.toBe(ana.id);
      await expect(opens(next)).resolves.toBe(ana.id);

      await expect(
        devices.remove(ana.id, deviceIdOf(ana.key))
      ).resolves.toBeTruthy();
      await expect(people.removedKey(ana.key)).resolves.toBeTruthy();
      await expect(opens(ana.key)).resolves.toBeUndefined();
      await expect(opens(next)).resolves.toBe(ana.id);
      const told = await pool.query(
        "SELECT key_hash, level FROM push_devices WHERE endpoint = 'https://push.example/ana'"
      );
      expect(told.rows).toStrictEqual([
        { key_hash: hashes.next, level: "mine" },
      ]);
      const known = await pool.query(
        "SELECT key_hash FROM known_browsers WHERE id = 'browser-ana'"
      );
      expect(known.rows).toStrictEqual([{ key_hash: hashes.next }]);
    }, 60_000);

    it("isn't made from a key that opens nothing, nor brought back once disconnected", async () => {
      const ana = await newcomer();
      const next = newKey();
      await expect(renewKey(pool, newKey(), next)).resolves.toBeFalsy();
      await expect(renewKey(pool, ana.key, next)).resolves.toBeTruthy();
      await expect(
        devices.remove(ana.id, deviceIdOf(next))
      ).resolves.toBeTruthy();
      await expect(renewKey(pool, ana.key, next)).resolves.toBeFalsy();
      await expect(opens(next)).resolves.toBeUndefined();
      await admin.removePerson(FIXTURE.owner, ana.id);
      const another = newKey();
      await expect(renewKey(pool, ana.key, another)).resolves.toBeFalsy();
      await expect(opens(another)).resolves.toBeUndefined();
    }, 60_000);
  }
);
