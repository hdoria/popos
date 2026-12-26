// The installation's key at the search service (docs/adr/0018-paginas-da-web.md), on PostgreSQL, through the calls of a
// signed-in page: who sees and changes it, and the places it must never be in. The service is the test's own.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import { PostgresPeople } from "../src/core/postgres/people";
import { Refusal } from "../src/core/postgres/refusal";
import { sealer } from "../src/core/postgres/sealing";
import { PostgresTeamHistory } from "../src/core/postgres/team-history";
import { PostgresWebSearch } from "../src/core/postgres/web-search";
import type { PostgresMethod } from "../src/server/postgres-chat";
import { serveWebSearch } from "../src/server/postgres-web-search";
import { L } from "../src/shared/lang";
import { fakeSearch, searches } from "./helpers/fake-search-service";
import type { FakeSearch } from "./helpers/fake-search-service";
import {
  cleanProof,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const { owner } = FIXTURE;
const KEY = "exa-key-0123456789abcdef";
const OTHER = "exa-key-fedcba9876543210";

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "the key agents search the web with",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let service: FakeSearch;
    let web: PostgresWebSearch;
    let made = 0;

    const sealing = (installation: string) =>
      sealer(
        Buffer.from(alpha.secrets.serverKey, "base64"),
        installation,
        "web search v1"
      );

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-web-search-key-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
    }, 300_000);

    beforeEach(async () => {
      service = await fakeSearch();
      web = new PostgresWebSearch(pool, {
        fetch: service.fetch,
        sealer: sealing(alpha.identity.id),
      });
      await web.remove(owner);
      await pool.query("DELETE FROM activity WHERE target = 'web-search'");
    });

    afterEach(async () => {
      await service.close();
      await pool.query("DELETE FROM allowed_destinations");
    });

    afterAll(async () => {
      await pool?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    const joins = async (role: "admin" | "member") => {
      const { code } = await new PostgresAdministration(pool).createInvite(
        owner,
        { role }
      );
      const joined = await new PostgresPeople(pool).join(
        code,
        `Keeper ${(made += 1)}`
      );
      if ("error" in joined) {
        throw new Error(joined.error);
      }
      return joined.person.id;
    };

    const rows = async (sql: string): Promise<unknown[]> => {
      const found = await pool.query<Record<string, unknown>>(sql);
      return found.rows;
    };

    it("is the owner's and administrators' to see and change, and nobody else's", async () => {
      const member = await joins("member");
      const admin = await joins("admin");
      await web.connect(admin, KEY);
      service.asked.length = 0;
      for (const attempt of [
        async () => await web.settings(member),
        async () => {
          await web.connect(member, OTHER);
        },
        async () => {
          await web.check(member);
        },
        async () => {
          await web.remove(member);
        },
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other, as a page would
        await expect(attempt()).rejects.toMatchObject({ code: "not-allowed" });
      }
      // Refused before anything went out: nobody else has the service told of a key.
      expect(service.asked).toStrictEqual([]);
      await expect(web.settings(admin)).resolves.toMatchObject({
        key: { last4: "cdef", state: "ready" },
      });
    }, 60_000);

    it("goes only in a header, and is nowhere a person, a log or a copy reads it", async () => {
      await web.connect(owner, `  ${KEY}\n`);
      await web.connect(owner, OTHER);
      await web.check(owner);
      expect(service.asked.map((a) => a.address)).toStrictEqual(
        Array.from(
          { length: 3 },
          () => "https://api.exa.ai/websets/v0/teams/me"
        )
      );
      expect(service.asked.map((a) => a.headers["x-api-key"])).toStrictEqual([
        KEY,
        OTHER,
        OTHER,
      ]);
      // Checking one searches for nothing.
      expect(searches(service)).toStrictEqual([]);
      const seen = JSON.stringify([
        await web.settings(owner),
        await rows("SELECT * FROM web_search"),
        await rows("SELECT * FROM activity"),
        await new PostgresTeamHistory(pool).activity(owner),
      ]);
      for (const key of [KEY, OTHER]) {
        expect(seen).not.toContain(key);
        expect(seen).not.toContain(Buffer.from(key).toString("base64"));
      }
      await web.remove(owner);
      await web.remove(owner);
      await expect(web.settings(owner)).resolves.toStrictEqual({ key: null });
      await expect(
        rows(
          "SELECT kind, detail FROM activity WHERE target = 'web-search' ORDER BY kind"
        )
      ).resolves.toStrictEqual(
        ["key_checked", "key_connected", "key_removed", "key_replaced"].map(
          (kind) => ({ detail: '{"name":"Exa"}', kind: `web.${kind}` })
        )
      );
    }, 60_000);

    it("is kept only once the service takes it, and one there stays when another is refused", async () => {
      await web.connect(owner, KEY);
      for (const [status, why] of [
        [401, "refused"],
        [402, "credit"],
        [429, "limit"],
        [500, "unavailable"],
      ] as const) {
        service.status = status;
        const said = L(`core.webSearch.${why}`, { service: "Exa" });
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other, with an answer each
        await expect(web.connect(owner, OTHER)).rejects.toThrow(said);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other, with an answer each
        await expect(web.check(owner)).rejects.toThrow(said);
      }
      for (const odd of ["", "a b", "x".repeat(5000), 4, null]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other, as a page would
        await expect(web.connect(owner, odd)).rejects.toThrow(/\S/u);
      }
      await expect(web.settings(owner)).resolves.toMatchObject({
        key: { last4: KEY.slice(-4) },
      });
    }, 60_000);

    it("opens only on its own server, and asks nothing where the team left the service out", async () => {
      await web.connect(owner, KEY);
      const elsewhere = new PostgresWebSearch(pool, {
        fetch: service.fetch,
        sealer: sealing("another-installation"),
      });
      await expect(elsewhere.settings(owner)).resolves.toMatchObject({
        key: { state: "unreadable" },
      });
      service.asked.length = 0;
      await expect(elsewhere.check(owner)).rejects.toThrow(/\S/u);
      await pool.query(
        "INSERT INTO allowed_destinations (restricted, domains, revision) VALUES (true, '[]', 1)"
      );
      await expect(web.check(owner)).rejects.toThrow("api.exa.ai");
      await expect(web.connect(owner, OTHER)).rejects.toThrow("api.exa.ai");
      expect(service.asked).toStrictEqual([]);
    }, 60_000);

    it("waits for a check after a restore", async () => {
      await web.connect(owner, KEY);
      await pool.query("UPDATE web_search SET status = 'review'");
      await expect(web.settings(owner)).resolves.toMatchObject({
        key: { state: "review" },
      });
      await web.check(owner);
      await expect(web.settings(owner)).resolves.toMatchObject({
        key: { state: "ready" },
      });
    }, 60_000);

    it("answers a page's calls as the person who signed in, and tells the others that it changed", async () => {
      const member = await joins("member");
      const calls = new Map<string, PostgresMethod>();
      const connectionsChanged = vi.fn<() => void>();
      const register = (method: string, answer: PostgresMethod): void => {
        calls.set(method, answer);
      };
      serveWebSearch({ connectionsChanged, register }, web);
      const call = async (method: string, id: string, params?: unknown) =>
        await calls.get(method)?.({
          now: Date.now(),
          params,
          person: { about: "", id, name: "Someone", role: "member" },
        });
      await call("setWebSearchKey", owner, { key: KEY });
      await expect(call("webSearch", owner)).resolves.toMatchObject({
        key: { last4: "cdef" },
      });
      await call("checkWebSearchKey", owner);
      expect(connectionsChanged).toHaveBeenCalledTimes(2);
      for (const wrong of [undefined, {}, { key: 4 }]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other, as a page would
        await expect(
          call("setWebSearchKey", owner, wrong)
        ).rejects.toBeInstanceOf(Refusal);
      }
      for (const method of ["webSearch", "removeWebSearchKey"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other, as a page would
        await expect(call(method, member)).rejects.toMatchObject({
          code: "not-allowed",
        });
      }
      await call("removeWebSearchKey", owner);
      expect(connectionsChanged).toHaveBeenCalledTimes(3);
      await expect(call("webSearch", owner)).resolves.toStrictEqual({
        key: null,
      });
    }, 60_000);
  }
);
