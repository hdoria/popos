// The statements that ops/update.ts runs on a real PostgreSQL: the copy made
// beside the database, the way back to it, and a run that stopped between two of
// them. These start a server in Docker, so they run only with POSTGRES_PROOF=1.
// The rest of the command is in test/update.test.ts.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "pg";
import type { PoolConfig } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { APP_ROLE, newIdentity, rolesSql } from "../ops/installation";
import {
  COPIED,
  FORGET,
  IS_ASIDE,
  LEAVE,
  PUT_BACK,
  SET_ASIDE,
} from "../ops/update";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  loadProof,
  prepareProof,
} from "./helpers/postgres-proof";

function ended(): void {
  // A session that is ended from the other side says so here, and that is
  // expected.
}

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "moving a database to another version and back",
  () => {
    const identity = newIdentity("acme");
    let root = "";
    let admin: PoolConfig = {};
    const clients: Client[] = [];

    const as = async (
      user: "migrator" | "superuser" | "app",
      database = "popos"
    ): Promise<Client> => {
      const who = {
        app: { password: identity.appPassword, user: APP_ROLE },
        migrator: {
          password: identity.migrationPassword,
          user: "popos_migrator",
        },
        superuser: {},
      }[user];
      const client = new Client({ ...admin, database, ...who });
      client.on("error", ended);
      await client.connect();
      clients.push(client);
      return client;
    };
    const leave = async (): Promise<void> => {
      await Promise.all(
        clients.splice(0).map(async (client) => {
          await client.end();
        })
      );
    };

    // What psql does with a script, as far as these go: one statement after the
    // other, \gexec and \connect.
    const psql = async (text: string): Promise<string> => {
      let client = await as("superuser", "postgres");
      let pending = "";
      let last = "";
      for (const line of text.split("\n")) {
        const [, database] = /^\\connect (?<database>\w+)$/u.exec(line) ?? [];
        if (database !== undefined) {
          // oxlint-disable-next-line no-await-in-loop -- A script runs in order.
          client = await as("superuser", database);
        } else if (!line.startsWith("\\")) {
          pending += `${line}\n`;
        }
        const runs = line.endsWith(" \\gexec");
        if (runs || line.endsWith(";")) {
          // oxlint-disable-next-line no-await-in-loop -- The same.
          const { rows } = await client.query<string[]>({
            rowMode: "array",
            text: pending.replace(" \\gexec", ""),
          });
          pending = "";
          last = rows.at(-1)?.[0] ?? "";
          if (runs && last !== "") {
            // oxlint-disable-next-line no-await-in-loop -- The same.
            await client.query(last);
          }
        }
      }
      return last;
    };
    const run = async (statements: string[]): Promise<string> =>
      await psql(statements.join("\n"));

    const databases = async (): Promise<string[]> => {
      const client = await as("superuser", "postgres");
      const { rows } = await client.query<{ is: string }>(
        `SELECT datname || CASE WHEN datallowconn THEN '' ELSE ' (closed)' END AS is
           FROM pg_database WHERE datname LIKE 'popos%' ORDER BY datname`
      );
      return rows.map((row) => row.is);
    };
    const said = async (): Promise<string[]> => {
      const client = await as("app");
      const { rows } = await client.query<{ text: string }>(
        "SELECT text FROM said ORDER BY id"
      );
      return rows.map((row) => row.text);
    };
    // What another version does as it starts, and one thing written on it.
    const move = async (): Promise<void> => {
      const migrator = await as("migrator");
      await migrator.query(
        "ALTER TABLE said ADD COLUMN mood text; CREATE TABLE moods (name text)"
      );
      const app = await as("app");
      await app.query(
        "INSERT INTO said (text, mood) VALUES ('on the new', 'ok')"
      );
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-update-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [alpha] = loadProof(root);
      if (!alpha) {
        throw new Error("no installation");
      }
      admin = connection(alpha, "admin");
    }, 300_000);

    beforeEach(async () => {
      await leave();
      await run([...FORGET, "DROP DATABASE IF EXISTS popos WITH (FORCE);"]);
      await psql(rolesSql(identity));
      const migrator = await as("migrator");
      await migrator.query(
        "CREATE TABLE said (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, text text NOT NULL)"
      );
      const app = await as("app");
      await app.query("INSERT INTO said (text) VALUES ('before')");
    });

    afterAll(async () => {
      await leave();
      if (root && existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root) {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    it("copies it with someone connected, and lets nobody into the copy", async () => {
      const open = await as("app");
      await expect(run(SET_ASIDE)).resolves.toBe(COPIED);
      await expect(open.query("SELECT 1")).rejects.toThrow(/./u);
      await expect(databases()).resolves.toStrictEqual([
        "popos",
        "popos_before (closed)",
      ]);
      await expect(said()).resolves.toStrictEqual(["before"]);
      await expect(run([IS_ASIDE])).resolves.toBe("1");
      // Made again, it holds what is there now.
      await move();
      await run(SET_ASIDE);
      await run(PUT_BACK);
      await expect(said()).resolves.toStrictEqual(["before", "on the new"]);
    });

    it("brings back what was there, with the same rights, and nothing of the other version", async () => {
      await run(SET_ASIDE);
      await move();
      await run(PUT_BACK);
      await psql(rolesSql(identity));
      await expect(databases()).resolves.toStrictEqual([
        "popos",
        "popos_failed (closed)",
      ]);
      await expect(run([IS_ASIDE])).resolves.toBe("0");
      await expect(said()).resolves.toStrictEqual(["before"]);

      const app = await as("app");
      await expect(app.query("SELECT mood FROM said")).rejects.toThrow("mood");
      await expect(app.query("SELECT * FROM moods")).rejects.toThrow("moods");
      await expect(app.query("CREATE TABLE mine (n int)")).rejects.toThrow(
        "permission denied"
      );
      await app.query("INSERT INTO said (text) VALUES ('after')");
      await expect(said()).resolves.toStrictEqual(["before", "after"]);
      // The migrations of the next try find what they need.
      await move();

      await run(FORGET);
      await expect(databases()).resolves.toStrictEqual(["popos"]);
      await expect(said()).resolves.toStrictEqual([
        "before",
        "after",
        "on the new",
      ]);
    });

    it("starts over on what an earlier move left", async () => {
      const superuser = await as("superuser", "postgres");
      await superuser.query("CREATE DATABASE popos_failed");
      await superuser.query("CREATE DATABASE popos_before");
      await run(SET_ASIDE);
      await expect(databases()).resolves.toStrictEqual([
        "popos",
        "popos_before (closed)",
      ]);
      await move();
      await run(PUT_BACK);
      await expect(said()).resolves.toStrictEqual(["before"]);
    });

    // psql runs what it has when its input ends, with or without the semicolon.
    it("keeps the database in use when what removes the others is cut short anywhere", async () => {
      await leave();
      const superuser = await as("superuser", "postgres");
      for (const statement of FORGET) {
        for (let end = 1; end <= statement.length; end += 1) {
          // oxlint-disable-next-line no-await-in-loop -- One connection, one at a time.
          await superuser.query(statement.slice(0, end)).catch(ended);
        }
      }
      await expect(databases()).resolves.toStrictEqual(["popos"]);
      // Nothing else kept it there: without the quotes, a cut removes it.
      await superuser.query("DROP DATABASE IF EXISTS popos");
      await expect(databases()).resolves.toStrictEqual([]);
    });

    it("brings back the login of each WhatsApp number, and lets nobody else in", async () => {
      const link = "wa_0f6b1d1c2e3a4b5c8d9e0f1a2b3c4d5e";
      const superuser = await as("superuser");
      for (const role of [link, "stranger"]) {
        // oxlint-disable-next-line no-await-in-loop -- One connection, one at a time.
        await superuser.query(
          `CREATE ROLE ${role} LOGIN PASSWORD '${identity.appPassword}'`
        );
      }
      await superuser.query(`GRANT CONNECT ON DATABASE popos TO ${link}`);
      await run(SET_ASIDE);
      await move();
      await run(PUT_BACK);
      await psql(rolesSql(identity));
      const enters = async (user: string): Promise<string> => {
        const client = new Client({
          ...admin,
          database: "popos",
          password: identity.appPassword,
          user,
        });
        client.on("error", ended);
        await client.connect();
        clients.push(client);
        const { rows } = await client.query<{ who: string }>(
          "SELECT current_user AS who"
        );
        return rows[0]?.who ?? "";
      };
      await expect(enters(link)).resolves.toBe(link);
      await expect(enters("stranger")).rejects.toThrow("permission denied");
    });

    it.each(SET_ASIDE.map((_, done) => ({ done })))(
      "opens it again when the copy stopped after $done of its statements",
      async ({ done }) => {
        await run(SET_ASIDE.slice(0, done));
        await run(LEAVE);
        await expect(said()).resolves.toStrictEqual(["before"]);
        await run(FORGET);
        await expect(databases()).resolves.toStrictEqual(["popos"]);
        await expect(said()).resolves.toStrictEqual(["before"]);
      }
    );

    it.each(PUT_BACK.map((_, done) => ({ done })))(
      "ends a way back that stopped after $done of its statements",
      async ({ done }) => {
        await run(SET_ASIDE);
        await move();
        await run(PUT_BACK.slice(0, done));
        // Whoever was cut off in the middle of a transaction takes it back.
        await leave();
        const aside = (await run([IS_ASIDE])) === "1";
        await run(aside ? PUT_BACK : LEAVE);
        await expect(said()).resolves.toStrictEqual(["before"]);
        await run(FORGET);
        await expect(databases()).resolves.toStrictEqual(["popos"]);
        await expect(said()).resolves.toStrictEqual(["before"]);
      }
    );
  }
);
