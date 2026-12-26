// The connectors of an installation on PostgreSQL (docs/adr/0011): who may
// connect a service, where what signs in to it can and can't be seen, the
// sign-in's way there and back, what each agent may do, and what is left of it
// all when a sign-in ends, a person goes or a copy is restored. The services
// are servers of the test's own. Real PostgreSQL in Docker: only with
// POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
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
import { agentChat } from "../src/core/postgres/agent-chat";
import { PostgresAiConnections } from "../src/core/postgres/ai-connections";
import { aiKeys } from "../src/core/postgres/ai-keys";
import { PostgresConnectors } from "../src/core/postgres/connectors";
import { loadMigrations, migrate } from "../src/core/postgres/migrations";
import { PostgresPeople } from "../src/core/postgres/people";
import { reconcile } from "../src/core/postgres/restore";
import { sealer } from "../src/core/postgres/sealing";
import { PostgresTeamHistory } from "../src/core/postgres/team-history";
import { INTERNAL_ENV, remoteFetch } from "../src/core/remote-mcp/reach";
import { AdministrationRefusal } from "../src/shared/administration";
import { CONNECTION_LIMITS } from "../src/shared/connections";
import type { ConnectOutcome } from "../src/shared/connections";
import {
  ANY_DESTINATION,
  DESTINATION_LIMITS,
} from "../src/shared/destinations";
import { L } from "../src/shared/lang";
import { noPrograms } from "./helpers/fake-claude";
import { fakeRemote } from "./helpers/fake-remote-mcp";
import type { FakeRemote } from "./helpers/fake-remote-mcp";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  scratchDatabase,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const TOKEN = "fixture-service-token-that-opens-nothing-AbC1";
const OTHER_TOKEN = "fixture-service-token-that-opens-nothing-XyZ2";
const CALLBACK = "https://popos.example/connectors/callback";
const MIGRATION = 56;
const { owner } = FIXTURE;

const READ = { annotations: { readOnlyHint: true }, name: "list_issues" };
const WRITE = { name: "create_issue" };
const UNSURE = { annotations: { title: "Read only" }, name: "get_everything" };

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    if (error instanceof AdministrationRefusal) {
      return error.code;
    }
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

const idOf = (outcome: ConnectOutcome): string => {
  if (!("id" in outcome)) {
    throw new Error(`Not connected: ${JSON.stringify(outcome)}`);
  }
  return outcome.id;
};
const pageOf = (outcome: ConnectOutcome): URL => {
  if (!("page" in outcome)) {
    throw new Error(`No page to sign in at: ${JSON.stringify(outcome)}`);
  }
  return new URL(outcome.page);
};

const signInOf = (outcome: ConnectOutcome): string =>
  "page" in outcome ? outcome.signIn : "";

const byToken = (fake: FakeRemote, name = "Tracker", token = TOKEN) => ({
  auth: "token",
  name,
  token,
  url: fake.url,
});

// What the person's browser brings back from the service's page.
const signInAt = async (page: URL) => {
  const back = await fetch(page, { redirect: "manual" });
  const to = new URL(back.headers.get("location") ?? "");
  expect(to.origin + to.pathname).toBe(CALLBACK);
  return {
    code: to.searchParams.get("code"),
    iss: to.searchParams.get("iss"),
    state: to.searchParams.get("state") ?? "",
  };
};

// Everything the database holds, as a dump would have it.
const everything = async (pool: Pool): Promise<string> => {
  const { rows } = await pool.query<{ name: string }>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'"
  );
  const all = await Promise.all(
    rows.map(async ({ name }) => await pool.query(`SELECT * FROM "${name}"`))
  );
  return JSON.stringify(all.map((r) => r.rows as unknown));
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "connectors on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let beta: ProofInstallation;
    let sql: Pool;
    let root = "";
    const pools: Pool[] = [];
    const fakes: FakeRemote[] = [];
    let logged: unknown[][] = [];
    const keepLog = (...args: unknown[]): void => {
      logged.push(args);
    };
    let joined = 0;

    const service = async (
      o: Parameters<typeof fakeRemote>[0] = {}
    ): Promise<FakeRemote> => {
      const fake = await fakeRemote({ tools: [READ, WRITE, UNSURE], ...o });
      fakes.push(fake);
      return fake;
    };

    const server = async (
      fake: FakeRemote | undefined,
      o: {
        // Another name for the same service, as where its sign-in is renewed.
        alias?: string;
        installation?: ProofInstallation;
        serverKey?: Buffer;
      } = {}
    ) => {
      const installation = o.installation ?? alpha;
      const pool = await startInstallation(installation);
      pools.push(pool);
      const { alias } = o;
      const internal = fake === undefined ? [] : [fake.origin];
      const real = remoteFetch({ internal });
      const changed = vi.fn<() => void>();
      const key =
        o.serverKey ?? Buffer.from(installation.secrets.serverKey, "base64");
      const connectors = new PostgresConnectors(pool, {
        callback: CALLBACK,
        changed,
        fetch: async (url, init) => {
          const at = String(url);
          return await real(
            alias === undefined || fake === undefined
              ? at
              : at.replace(alias, fake.origin),
            init
          );
        },
        internal: alias === undefined ? internal : [...internal, alias],
        name: "PopOS",
        sealer: sealer(key, installation.identity.id, "connectors v1"),
      });
      const admin = new PostgresAdministration(pool);
      const people = new PostgresPeople(pool);
      const joins = async (role: "admin" | "member"): Promise<string> => {
        const { code } = await admin.createInvite(owner, { role });
        const out = await people.join(code, `Fictional ${(joined += 1)}`);
        if ("error" in out) {
          throw new Error(out.error);
        }
        return out.person.id;
      };
      // No provider is connected, so nothing here answers.
      const { agents } = agentChat(pool, {
        deliver: () => {},
        revocations: revocationsOf(installation),
        service: new PostgresAiConnections(pool, {
          env: {},
          keys: aiKeys(key, installation.identity.id),
          programs: noPrograms(),
        }),
      });
      return { admin, agents, changed, connectors, joins, pool };
    };

    const cleared = async (): Promise<void> => {
      await sql.query("DELETE FROM connectors");
      await sql.query("DELETE FROM allowed_destinations");
      await sql.query(
        "DELETE FROM activity WHERE kind LIKE 'connector.%' OR kind LIKE 'destination.%'"
      );
    };

    beforeAll(async () => {
      process.env.TUCANO_LOCALE = "en";
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-mcp-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first, second] = loadProof(root);
      if (first === undefined || second === undefined) {
        throw new Error("Two installations are needed");
      }
      alpha = first;
      beta = second;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
    }, 300_000);

    beforeEach(() => {
      logged = [];
      for (const level of ["log", "info", "warn", "error"] as const) {
        vi.spyOn(console, level).mockImplementation(keepLog);
      }
    });

    afterEach(async () => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      await Promise.all(
        fakes.splice(0).map(async (f) => {
          await f.close();
        })
      );
      await cleared();
      await Promise.all(
        pools.splice(0).map(async (p) => {
          await p.end();
        })
      );
    });

    afterAll(async () => {
      await sql?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    it("lets only the owner and administrators see, connect or change a service", async () => {
      const fake = await service({ auth: { token: TOKEN } });
      const s = await server(fake);
      const id = idOf(await s.connectors.connect(owner, byToken(fake)));
      const agent = await s.agents.create(owner, {
        handle: "roles",
        name: "Roles",
      });
      const everyone = (by: string) => [
        s.connectors.list(by),
        s.connectors.tools(by, id),
        s.connectors.connect(by, byToken(fake, "Another")),
        s.connectors.reconnect(by, { id, token: TOKEN }),
        s.connectors.check(by, id),
        s.connectors.rename(by, id, "Renamed"),
        s.connectors.setAccess(by, { agentId: agent.id, id, level: "read" }),
      ];
      // Managing agents is not enough: a service is the installation's.
      const manager = await s.joins("member");
      const { role } = await s.admin.createRole(owner, {
        name: "Agent keepers",
        permissions: ["manage_agents"],
      });
      await s.admin.changePersonRoles(owner, manager, {
        add: [role.id],
        remove: [],
      });
      const before = fake.asked.length;
      const refused = await Promise.all(
        [FIXTURE.member, manager]
          .flatMap((by) => [...everyone(by), s.connectors.remove(by, id)])
          .map(refusal)
      );
      expect(new Set(refused)).toStrictEqual(new Set(["not-allowed"]));
      expect(fake.asked).toHaveLength(before);

      const admin = await s.joins("admin");
      const allowed = await Promise.all(everyone(admin).map(refusal));
      expect(new Set(allowed)).toStrictEqual(new Set(["ok"]));
      await expect(refusal(s.connectors.remove(admin, id))).resolves.toBe("ok");
    }, 60_000);

    it("keeps a service only after it lists its tools, and its secret nowhere in sight", async () => {
      const fake = await service({ auth: { token: TOKEN } });
      const s = await server(fake);
      await expect(
        refusal(
          s.connectors.connect(owner, byToken(fake, "Tracker", OTHER_TOKEN))
        )
      ).resolves.toBe(L("core.remote.unauthorized"));
      await expect(s.connectors.list(owner)).resolves.toStrictEqual({
        callback: CALLBACK,
        connections: [],
        destinations: ANY_DESTINATION,
        refused: [],
        signedIn: [],
      });

      const id = idOf(await s.connectors.connect(owner, byToken(fake)));
      const view = await s.connectors.list(owner);
      expect(view.connections).toMatchObject([
        {
          access: [],
          auth: "token",
          id,
          name: "Tracker",
          origin: fake.origin,
          reads: 1,
          state: "ready",
          writes: 2,
        },
      ]);
      const tools = await s.connectors.tools(owner, id);
      expect(tools.map((t) => [t.name, t.reads])).toStrictEqual([
        ["create_issue", false],
        ["get_everything", false],
        ["list_issues", true],
      ]);

      await s.connectors.reconnect(owner, { id, token: TOKEN });
      await s.connectors.check(owner, id);
      const history = await new PostgresTeamHistory(s.pool).activity(owner, {
        kind: "connector",
      });
      expect(history.map((e) => [e.kind, e.detail])).toStrictEqual([
        ["connector.checked", { name: "Tracker" }],
        ["connector.reconnected", { name: "Tracker" }],
        ["connector.connected", { name: "Tracker" }],
      ]);
      const seen = JSON.stringify([
        await everything(s.pool),
        view,
        tools,
        history,
        logged,
      ]);
      expect(seen).not.toContain(TOKEN);
      expect(seen).not.toContain(OTHER_TOKEN);
      // Nor the whole address: a path may be a secret of its own.
      await expect(everything(s.pool)).resolves.not.toContain(fake.url);
    }, 60_000);

    it("signs in on the service's page, with a state that works once and for who started", async () => {
      const fake = await service({ auth: "oauth" });
      const s = await server(fake);
      const admin = await s.joins("admin");
      const asked = { auth: "oauth", name: "Tracker", url: fake.url };
      const page = pageOf(await s.connectors.connect(owner, asked));
      expect(page.searchParams.get("code_challenge_method")).toBe("S256");
      expect(page.searchParams.get("redirect_uri")).toBe(CALLBACK);
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [],
      });

      const back = await signInAt(page);
      const unknown = L("core.remote.signInUnknown");
      await expect(refusal(s.connectors.finish(admin, back))).resolves.toBe(
        unknown
      );
      await expect(
        refusal(s.connectors.finish(owner, { ...back, state: "made-up" }))
      ).resolves.toBe(unknown);
      // The way back given twice at once, and again after: one trade, and the same yes to who started it.
      const traded = fake.oauth.live.size;
      const twice = [
        s.connectors.finish(owner, back),
        s.connectors.finish(owner, back),
      ];
      // Someone else in the middle of it hears nothing of how it goes.
      const meanwhile = refusal(s.connectors.finish(admin, back));
      await expect(Promise.all(twice)).resolves.toStrictEqual([
        { name: "Tracker" },
        { name: "Tracker" },
      ]);
      await expect(meanwhile).resolves.toBe(unknown);
      await expect(s.connectors.finish(owner, back)).resolves.toStrictEqual({
        name: "Tracker",
      });
      expect(fake.oauth.live.size).toBe(traded + 1);
      await expect(refusal(s.connectors.finish(admin, back))).resolves.toBe(
        unknown
      );
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [{ auth: "oauth", name: "Tracker", state: "ready" }],
      });

      const [access] = fake.oauth.live;
      const [refresh] = fake.oauth.refresh;
      const seen = JSON.stringify([await everything(s.pool), logged]);
      for (const secret of [access, refresh, back.code, back.state]) {
        expect(secret).toBeTruthy();
        expect(seen).not.toContain(secret);
      }

      // Only for as long as a sign-in lasts.
      vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ["Date"] });
      await expect(refusal(s.connectors.finish(owner, back))).resolves.toBe(
        unknown
      );
      vi.useRealTimers();
    }, 60_000);

    it("gives two calls for one refused sign-in the same no, and none a yes after", async () => {
      const fake = await service({ auth: "oauth" });
      const s = await server(fake);
      const asked = { auth: "oauth", name: "Tracker", url: fake.url };
      const back = await signInAt(
        pageOf(await s.connectors.connect(owner, asked))
      );
      const bad = { ...back, code: "made-up" };
      const [first, second] = await Promise.all([
        refusal(s.connectors.finish(owner, bad)),
        refusal(s.connectors.finish(owner, bad)),
      ]);
      expect(first).not.toBe("ok");
      expect(second).toBe(first);
      await expect(refusal(s.connectors.finish(owner, back))).resolves.toBe(
        L("core.remote.signInUnknown")
      );
    }, 60_000);

    it("connects nothing for a sign-in refused, late or of someone no longer an administrator", async () => {
      const fake = await service({ auth: "oauth" });
      const s = await server(fake);
      const asked = { auth: "oauth", name: "Tracker", url: fake.url };

      const refused = pageOf(await s.connectors.connect(owner, asked));
      const state = refused.searchParams.get("state") ?? "";
      await expect(
        refusal(s.connectors.finish(owner, { code: null, iss: null, state }))
      ).resolves.toBe(L("core.remote.signInDenied"));

      // Said by a browser nobody is signed in on: that one ends, and only it.
      const kept = await signInAt(
        pageOf(await s.connectors.connect(owner, asked))
      );
      const over = await signInAt(
        pageOf(await s.connectors.connect(owner, asked))
      );
      s.connectors.turnedDown("made-up");
      s.connectors.turnedDown(over.state);
      await expect(refusal(s.connectors.finish(owner, over))).resolves.toBe(
        L("core.remote.signInUnknown")
      );
      const { name } = await s.connectors.finish(owner, kept);
      expect(name).toBe("Tracker");
      const { connections } = await s.connectors.list(owner);
      await s.connectors.remove(owner, connections[0]?.id);

      const late = await signInAt(
        pageOf(await s.connectors.connect(owner, asked))
      );
      vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ["Date"] });
      await expect(refusal(s.connectors.finish(owner, late))).resolves.toBe(
        L("core.remote.signInUnknown")
      );
      vi.useRealTimers();

      // Suspended while away, even if already back.
      const admin = await s.joins("admin");
      const away = await signInAt(
        pageOf(await s.connectors.connect(admin, asked))
      );
      await s.admin.suspendPerson(owner, admin);
      await s.admin.reactivatePerson(owner, admin);
      await expect(refusal(s.connectors.finish(admin, away))).resolves.toBe(
        "not-allowed"
      );

      // Someone else's issuer, as a service taken over would send.
      const mixed = await signInAt(
        pageOf(await s.connectors.connect(owner, asked))
      );
      await expect(
        refusal(
          s.connectors.finish(owner, { ...mixed, iss: "https://evil.example" })
        )
      ).resolves.not.toBe("ok");
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [],
      });
    }, 60_000);

    it("tells whoever signed in, and no one else, which sign-in ended", async () => {
      const fake = await service({ auth: "oauth" });
      const s = await server(fake);
      const other = await s.joins("admin");
      const ended = async (personId: string) => {
        const { signedIn } = await s.connectors.list(personId);
        return signedIn;
      };
      const asked = { auth: "oauth", name: "Tracker", url: fake.url };
      const first = await s.connectors.connect(owner, asked);
      const second = await s.connectors.connect(owner, asked);
      await s.connectors.finish(owner, await signInAt(pageOf(first)));
      const { connections } = await s.connectors.list(owner);
      await expect(ended(owner)).resolves.toStrictEqual([signInOf(first)]);
      // One refused did not end, and neither a check nor someone else's says so.
      const denied = await signInAt(pageOf(second));
      await expect(
        refusal(s.connectors.finish(owner, { ...denied, code: null }))
      ).resolves.toBe(L("core.remote.signInDenied"));
      await s.connectors.check(owner, connections[0]?.id);
      await expect(ended(owner)).resolves.toStrictEqual([signInOf(first)]);
      await expect(ended(other)).resolves.toStrictEqual([]);
    }, 60_000);

    it("tells whoever started a sign-in, and no one else, that it was refused", async () => {
      const fake = await service({ auth: "oauth" });
      const s = await server(fake);
      const other = await s.joins("admin");
      const asked = { auth: "oauth", name: "Tracker", url: fake.url };
      const begin = async (personId: string) => {
        const out = await s.connectors.connect(personId, asked);
        const state = pageOf(out).searchParams.get("state") ?? "";
        return { id: signInOf(out), page: pageOf(out), state };
      };
      const refused = async (personId: string) => {
        const view = await s.connectors.list(personId);
        return view.refused;
      };
      const [mine, going, theirs] = [
        await begin(owner),
        await begin(owner),
        await begin(other),
      ];
      // Nobody's sign-in is refused, and nobody is told to look again.
      s.connectors.turnedDown("made-up");
      expect(s.changed).not.toHaveBeenCalled();
      await expect(refused(owner)).resolves.toStrictEqual([]);

      s.connectors.turnedDown(mine.state);
      s.connectors.turnedDown(mine.state);
      expect(s.changed).toHaveBeenCalledOnce();
      await expect(refused(owner)).resolves.toStrictEqual([mine.id]);
      await expect(refused(other)).resolves.toStrictEqual([]);
      s.connectors.turnedDown(theirs.state);
      await expect(refused(owner)).resolves.toStrictEqual([mine.id]);
      await expect(refused(other)).resolves.toStrictEqual([theirs.id]);

      // The one still under way goes on.
      await s.connectors.finish(owner, await signInAt(going.page));
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        refused: [mine.id],
        signedIn: [going.id],
      });

      // Said to a browser the person is signed in on, or by the service when the code is traded.
      s.changed.mockClear();
      const [denied, bad] = [await begin(owner), await begin(owner)];
      const { state } = denied;
      await refusal(
        s.connectors.finish(owner, { code: null, iss: null, state })
      );
      await refusal(
        s.connectors.finish(owner, {
          ...(await signInAt(bad.page)),
          code: "made-up",
        })
      );
      expect(s.changed).toHaveBeenCalledTimes(2);
      await expect(refused(owner)).resolves.toStrictEqual([
        mine.id,
        denied.id,
        bad.id,
      ]);

      // Only for as long as a sign-in lasts.
      const late = await begin(owner);
      vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ["Date"] });
      s.connectors.turnedDown(late.state);
      await expect(refused(owner)).resolves.toStrictEqual([]);
      vi.useRealTimers();
    }, 60_000);

    it("keeps only the last of the sign-ins refused", async () => {
      const fake = await service({ auth: "oauth" });
      const s = await server(fake);
      const asked = { auth: "oauth", name: "Tracker", url: fake.url };
      const ids: string[] = [];
      for (let i = 0; i < 102; i += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each is refused before the next begins
        const out = await s.connectors.connect(owner, asked);
        s.connectors.turnedDown(pageOf(out).searchParams.get("state") ?? "");
        ids.push(signInOf(out));
      }
      const { refused } = await s.connectors.list(owner);
      expect(refused).toStrictEqual(ids.slice(-100));
    }, 120_000);

    it("asks for the company's own app where the service registers none", async () => {
      const fake = await service({ auth: "oauth" });
      fake.oauth.app = { id: "our-app", secret: "our-app-secret-AbC" };
      const s = await server(fake);
      const asked = { auth: "oauth", name: "Tracker", url: fake.url };
      await expect(s.connectors.connect(owner, asked)).resolves.toStrictEqual({
        needsApp: true,
      });
      const app = { clientId: "our-app", clientSecret: "our-app-secret-AbC" };
      const page = pageOf(await s.connectors.connect(owner, { ...asked, app }));
      expect(page.searchParams.get("client_id")).toBe("our-app");
      await s.connectors.finish(owner, await signInAt(page));
      await expect(everything(s.pool)).resolves.not.toContain(app.clientSecret);

      // The app is kept, so signing in again asks for nothing.
      const { connections } = await s.connectors.list(owner);
      const id = connections[0]?.id;
      const again = pageOf(await s.connectors.reconnect(owner, { id }));
      expect(again.searchParams.get("client_id")).toBe("our-app");
      await s.connectors.finish(owner, await signInAt(again));
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [{ id, state: "ready" }],
      });

      // Codes traded elsewhere now: the app's secret is not sent there unless
      // someone types it again.
      fake.oauth.metadata = { token_endpoint: `${fake.origin}/elsewhere` };
      await expect(
        s.connectors.reconnect(owner, { id })
      ).resolves.toStrictEqual({ needsApp: true });
      const typed = await s.connectors.reconnect(owner, { app, id });
      expect(pageOf(typed).searchParams.get("client_id")).toBe("our-app");
    }, 60_000);

    it("renews a sign-in before it ends or when refused, and says when it is over", async () => {
      const fake = await service({ auth: "oauth" });
      const s = await server(fake);
      fake.oauth.accessSeconds = 30;
      const asked = { auth: "oauth", name: "Tracker", url: fake.url };
      const back = await signInAt(
        pageOf(await s.connectors.connect(owner, asked))
      );
      await s.connectors.finish(owner, back);
      const { connections } = await s.connectors.list(owner);
      const id = connections[0]?.id;

      // About to end: renewed first, and once for all who ask together.
      const [first] = fake.oauth.live;
      fake.oauth.accessSeconds = 3600;
      const renewals = () =>
        fake.asked.filter((a) => a.body.includes("grant_type=refresh_token"));
      await Promise.all([
        s.connectors.check(owner, id),
        s.connectors.check(owner, id),
      ]);
      expect(renewals()).toHaveLength(1);

      // Taken back early by the service: a 401, renewed and asked again.
      fake.oauth.live.clear();
      await s.connectors.check(owner, id);
      expect(renewals()).toHaveLength(2);
      expect(fake.oauth.live.has(first ?? "")).toBeFalsy();

      // The renewal refused too: no agent uses it until signed in again.
      fake.oauth.live.clear();
      fake.oauth.refresh.clear();
      await expect(refusal(s.connectors.check(owner, id))).resolves.toBe(
        L("core.remote.unauthorized")
      );
      expect(s.changed).toHaveBeenCalledOnce();
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [{ id, state: "signin" }],
      });
      // A service that only failed for a moment is not a sign-in over.
      const again = pageOf(await s.connectors.reconnect(owner, { id }));
      await s.connectors.finish(owner, await signInAt(again));
      fake.oauth.live.clear();
      fake.oauth.tokenAnswer = {
        body: { error: "temporarily_unavailable" },
        status: 503,
      };
      await expect(refusal(s.connectors.check(owner, id))).resolves.toBe(
        L("core.remote.unreachable")
      );
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [{ id, state: "ready" }],
      });
      // Nor is one that answers with nothing at all, and the next one asks.
      delete fake.oauth.tokenAnswer;
      fake.before = (req, res) => {
        if (req.url !== "/token") {
          return false;
        }
        res.writeHead(101, { connection: "upgrade", upgrade: "other" });
        res.end();
        return true;
      };
      await expect(refusal(s.connectors.check(owner, id))).resolves.toBe(
        L("core.remote.unreachable")
      );
      delete fake.before;
      await expect(refusal(s.connectors.check(owner, id))).resolves.toBe("ok");
      fake.oauth.live.clear();
      // Renewed, and what came of it refused as well.
      fake.auth = { token: OTHER_TOKEN };
      await expect(refusal(s.connectors.check(owner, id))).resolves.toBe(
        L("core.remote.unauthorized")
      );
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [{ id, state: "signin" }],
      });
    }, 60_000);

    it("reaches no address inside the server's network, nor one without https", async () => {
      const fake = await service();
      const s = await server(undefined);
      const connect = async (url: string): Promise<string> =>
        await refusal(
          s.connectors.connect(owner, { auth: "none", name: "x", url })
        );
      const inside = L("core.remote.inside", { variable: INTERNAL_ENV });
      const { port } = new URL(fake.origin);
      const said = await Promise.all(
        [
          `https://127.0.0.1:${port}/mcp`,
          `https://localhost:${port}/mcp`,
          "https://169.254.169.254/latest/meta-data",
          "https://10.0.0.5/mcp",
          "https://172.17.0.1/mcp",
          "https://[::1]/mcp",
          "https://[::ffff:127.0.0.1]/mcp",
        ].map(connect)
      );
      expect(new Set(said)).toStrictEqual(new Set([inside]));
      await expect(connect(fake.url)).resolves.toBe(L("core.remote.insecure"));
      await expect(connect("https://user:pass@example.com/")).resolves.toBe(
        L("core.remote.insecure")
      );
      await expect(connect("file:///etc/passwd")).resolves.toBe(
        L("core.remote.insecure")
      );
      await expect(connect("not an address")).resolves.toBe(
        L("core.remote.addressInvalid")
      );
      expect(fake.asked).toStrictEqual([]);
    }, 60_000);

    it("follows a redirect to nowhere, and gives up on a slow or endless service", async () => {
      const fake = await service();
      const s = await server(fake);
      const connect = async (): Promise<string> =>
        await refusal(
          s.connectors.connect(owner, { auth: "none", url: fake.url })
        );
      fake.before = (_req, res) => {
        res.writeHead(307, { location: "http://169.254.169.254/latest" });
        res.end();
        return true;
      };
      await expect(connect()).resolves.toBe(L("core.remote.notMcp"));

      const late = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const clock = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) =>
          ms === 20_000 ? late.signal : timeout(ms)
        );
      fake.before = () => {
        late.abort(new DOMException("late", "TimeoutError"));
        return true;
      };
      await expect(connect()).resolves.toBe(L("core.remote.timeout"));
      clock.mockRestore();

      fake.before = (req, res) => {
        if (req.method !== "POST") {
          return false;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("x".repeat(5_000_000));
        return true;
      };
      await expect(connect()).resolves.toBe(L("core.remote.tooLarge"));
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [],
      });
    }, 60_000);

    it("lets only the owner and administrators say where agents may reach, and keeps it", async () => {
      const s = await server(undefined);
      const admin = await s.joins("admin");
      const member = await s.joins("member");
      const wanted = {
        domains: [" Example.com ", "*.example.com", "https://example.com/a"],
        restricted: true,
        revision: 0,
      };
      await expect(
        refusal(s.connectors.setDestinations(member, wanted))
      ).resolves.toBe("not-allowed");
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        destinations: ANY_DESTINATION,
      });

      const kept = {
        domains: ["example.com", "*.example.com"],
        restricted: true,
        revision: 1,
      };
      await expect(
        s.connectors.setDestinations(admin, wanted)
      ).resolves.toStrictEqual(kept);
      // Saved over what they did not see, or not a domain: nothing changes.
      const refused = [
        [wanted, L("core.destinations.changed")],
        [
          { ...kept, domains: ["*.com"] },
          L("shared.destinations.invalid", { typed: "*.com" }),
        ],
        [
          {
            ...kept,
            domains: Array.from(
              { length: DESTINATION_LIMITS.domains + 1 },
              (_, i) => `n${i}.example.com`
            ),
          },
          L("shared.destinations.tooMany", { max: DESTINATION_LIMITS.domains }),
        ],
        [{ ...kept, domains: "example.com" }, "invalid"],
        [{ ...kept, restricted: "false" }, "invalid"],
        [{ ...kept, revision: undefined }, L("core.destinations.changed")],
      ] as const;
      const said = refused.map(
        async ([p]) => await refusal(s.connectors.setDestinations(owner, p))
      );
      await expect(Promise.all(said)).resolves.toStrictEqual(
        refused.map(([, why]) => why)
      );
      // The same again is no change.
      await expect(
        s.connectors.setDestinations(owner, kept)
      ).resolves.toStrictEqual(kept);

      // Another start, and another installation.
      const again = await server(undefined);
      await expect(again.connectors.list(owner)).resolves.toMatchObject({
        destinations: kept,
      });
      const other = await server(undefined, { installation: beta });
      await expect(other.connectors.list(owner)).resolves.toMatchObject({
        destinations: ANY_DESTINATION,
      });

      await again.connectors.setDestinations(owner, {
        domains: ["example.com", "new.example"],
        restricted: false,
        revision: 1,
      });
      const history = await new PostgresTeamHistory(s.pool).activity(owner, {
        kind: "destination",
      });
      expect(history.map((e) => [e.personId, e.kind, e.detail])).toStrictEqual([
        [
          owner,
          "destination.changed",
          { added: "new.example", mode: "any", removed: "*.example.com" },
        ],
        [
          admin,
          "destination.changed",
          { added: "example.com, *.example.com", mode: "listed" },
        ],
      ]);

      await s.admin.suspendPerson(owner, admin);
      await expect(
        refusal(
          s.connectors.setDestinations(admin, {
            ...ANY_DESTINATION,
            revision: 2,
          })
        )
      ).resolves.toBe("not-allowed");
    }, 60_000);

    it("reaches no service the team left out, says where, and sends it no secret", async () => {
      const fake = await service({ auth: { token: TOKEN } });
      const s = await server(fake);
      const place = new URL(fake.origin).host;
      const blocked = L("core.destinations.blocked", { place });
      // Nobody set a list: as before there was one.
      const id = idOf(await s.connectors.connect(owner, byToken(fake)));
      const before = fake.asked.length;

      const domains = ["example.com"];
      await s.connectors.setDestinations(owner, {
        domains,
        restricted: true,
        revision: 0,
      });
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [{ blocked: [place], id, state: "ready" }],
      });
      const tried = [
        s.connectors.connect(owner, byToken(fake, "Other")),
        s.connectors.reconnect(owner, { id, token: OTHER_TOKEN }),
        s.connectors.check(owner, id),
      ].map(refusal);
      await expect(Promise.all(tried)).resolves.toStrictEqual([
        blocked,
        blocked,
        blocked,
      ]);
      expect(fake.asked).toHaveLength(before);
      const history = await new PostgresTeamHistory(s.pool).activity(owner, {
        kind: "destination.refused",
      });
      // Asked at the same time, so told in any order.
      const told = history.map((e) => JSON.stringify([e.personId, e.detail]));
      expect(told.toSorted()).toStrictEqual(
        ["Other", "Tracker", "Tracker"].map((name) =>
          JSON.stringify([owner, { destination: place, name }])
        )
      );
      const seen = JSON.stringify([await everything(s.pool), history, logged]);
      for (const secret of [TOKEN, OTHER_TOKEN, fake.url]) {
        expect(seen).not.toContain(secret);
      }

      await s.connectors.setDestinations(owner, {
        domains: [...domains, place],
        restricted: true,
        revision: 1,
      });
      await expect(refusal(s.connectors.check(owner, id))).resolves.toBe("ok");
      const { connections } = await s.connectors.list(owner);
      expect(connections[0]).not.toHaveProperty("blocked");

      // A rule nobody can read lets nothing out.
      const asked = fake.asked.length;
      await sql.query("ALTER TABLE allowed_destinations RENAME TO gone");
      try {
        await expect(refusal(s.connectors.check(owner, id))).resolves.not.toBe(
          "ok"
        );
      } finally {
        await sql.query("ALTER TABLE gone RENAME TO allowed_destinations");
      }
      expect(fake.asked).toHaveLength(asked);
    }, 60_000);

    it("checks where a sign-in is traded and renewed too, and keeps it when that is left out", async () => {
      const fake = await service({ auth: "oauth" });
      const { port } = new URL(fake.origin);
      const alias = `http://login.test:${port}`;
      const elsewhere = new URL(alias).host;
      const place = new URL(fake.origin).host;
      fake.oauth.metadata.token_endpoint = `${alias}/token`;
      const s = await server(fake, { alias });
      const blocked = L("core.destinations.blocked", { place: elsewhere });
      const asked = { auth: "oauth", name: "Tracker", url: fake.url };
      const allow = async (domains: string[]): Promise<void> => {
        const { destinations } = await s.connectors.list(owner);
        const { revision } = destinations;
        const p = { domains, restricted: true, revision };
        await s.connectors.setDestinations(owner, p);
      };
      const traded = () => fake.asked.filter((a) => a.path === "/token").length;

      // Before the person goes and signs in for nothing, and before this server
      // leaves an app at the service that nobody will use.
      await allow([place]);
      await expect(refusal(s.connectors.connect(owner, asked))).resolves.toBe(
        blocked
      );
      expect(fake.oauth.registered).toStrictEqual([]);
      // Left out while they were at the service's page.
      await allow([place, elsewhere]);
      const away = await signInAt(
        pageOf(await s.connectors.connect(owner, asked))
      );
      await allow([place]);
      await expect(refusal(s.connectors.finish(owner, away))).resolves.toBe(
        blocked
      );
      expect(traded()).toBe(0);

      await allow([place, elsewhere]);
      const back = await signInAt(
        pageOf(await s.connectors.connect(owner, asked))
      );
      await s.connectors.finish(owner, back);
      const { connections } = await s.connectors.list(owner);
      const id = connections[0]?.id;
      expect(traded()).toBe(1);

      // Not a sign-in that ended: let in again, it renews as it would have.
      await allow([place]);
      fake.oauth.live.clear();
      await expect(refusal(s.connectors.check(owner, id))).resolves.toBe(
        blocked
      );
      expect(traded()).toBe(1);
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [{ blocked: [elsewhere], id, state: "ready" }],
      });
      await allow([place, elsewhere]);
      await expect(refusal(s.connectors.check(owner, id))).resolves.toBe("ok");
      expect(traded()).toBe(2);
    }, 60_000);

    it("gives an agent nothing until told to, and takes it back with the agent or the connector", async () => {
      const fake = await service();
      const s = await server(fake);
      const asked = { auth: "none", name: "Tracker", url: fake.url };
      const id = idOf(await s.connectors.connect(owner, asked));
      const agent = await s.agents.create(owner, {
        handle: "access",
        name: "Access",
      });
      const levels = async (): Promise<unknown> => {
        const { connections } = await s.connectors.list(owner);
        return connections.map((c) => c.access);
      };
      const give = async (level: unknown, agentId: unknown = agent.id) =>
        await refusal(s.connectors.setAccess(owner, { agentId, id, level }));
      await expect(levels()).resolves.toStrictEqual([[]]);
      await expect(give("read")).resolves.toBe("ok");
      await expect(give("write")).resolves.toBe("ok");
      await expect(levels()).resolves.toStrictEqual([
        [{ agentId: agent.id, level: "write" }],
      ]);
      await expect(give("everything")).resolves.toBe("invalid");
      await expect(give("read", "nobody")).resolves.toBe(
        L("core.remote.agentGone")
      );
      await expect(give("none")).resolves.toBe("ok");
      await expect(give("none")).resolves.toBe("ok");
      await expect(levels()).resolves.toStrictEqual([[]]);
      const history = await new PostgresTeamHistory(s.pool).activity(owner, {
        kind: "connector",
      });
      expect(
        history
          .filter((e) => e.kind === "connector.access")
          .map((e) => e.detail?.level)
      ).toStrictEqual(["none", "write", "read"]);

      await give("read");
      await s.agents.archive(owner, agent.id, true);
      await expect(give("write")).resolves.toBe(L("core.remote.agentGone"));
      await s.agents.delete(owner, agent.id);
      await expect(levels()).resolves.toStrictEqual([[]]);

      const other = await s.agents.create(owner, {
        handle: "removed",
        name: "Removed",
      });
      await give("read", other.id);
      await s.connectors.remove(owner, id);
      const { rows } = await sql.query(
        "SELECT 1 FROM connector_access UNION ALL SELECT 1 FROM connector_tools"
      );
      expect(rows).toStrictEqual([]);
      await expect(refusal(s.connectors.check(owner, id))).resolves.toBe(
        "not-found"
      );
    }, 60_000);

    it("believes what the service says of its tools now, not what it said before", async () => {
      const fake = await service();
      const s = await server(fake);
      const asked = { auth: "none", name: "Tracker", url: fake.url };
      const id = idOf(await s.connectors.connect(owner, asked));
      fake.tools = [
        {
          ...READ,
          annotations: { destructiveHint: true, readOnlyHint: false },
        },
        { inputSchema: { type: "string" }, name: "malformed" },
      ];
      await s.connectors.check(owner, id);
      const tools = await s.connectors.tools(owner, id);
      expect(tools.map((t) => [t.name, t.reads])).toStrictEqual([
        ["list_issues", false],
      ]);
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [{ leftOut: 1, reads: 0, writes: 1 }],
      });
    }, 60_000);

    it("keeps nothing a check read with a sign-in replaced meanwhile", async () => {
      const fake = await service({ auth: { token: TOKEN } });
      const s = await server(fake);
      const id = idOf(await s.connectors.connect(owner, byToken(fake)));
      fake.tools = [WRITE];
      // Held at its last answer, the check ends after the new token is kept.
      const lists = () => fake.asked.filter((a) => a.rpc === "tools/list");
      const before = lists().length;
      let release: (() => void) | undefined;
      fake.beforeList = async () => {
        delete fake.beforeList;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      };
      const checking = refusal(s.connectors.check(owner, id));
      await vi.waitFor(() => {
        expect(release).toBeDefined();
      });
      fake.auth = { token: OTHER_TOKEN };
      fake.tools = [READ, WRITE];
      await s.connectors.reconnect(owner, { id, token: OTHER_TOKEN });
      release?.();
      await expect(checking).resolves.toBe("ok");
      // Read again with the new one.
      expect(lists()).toHaveLength(before + 3);
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [{ id, reads: 1, state: "ready", writes: 1 }],
      });
    }, 60_000);

    it("names each connector once", async () => {
      const fake = await service();
      const s = await server(fake);
      const asked = { auth: "none", name: "Tracker", url: fake.url };
      await s.connectors.connect(owner, asked);
      const second = idOf(await s.connectors.connect(owner, asked));
      const names = async () => {
        const { connections } = await s.connectors.list(owner);
        return connections.map((c) => c.name);
      };
      await expect(names()).resolves.toStrictEqual(["Tracker", "Tracker 2"]);
      const rename = async (name: string) =>
        await refusal(s.connectors.rename(owner, second, name));
      await expect(rename("tracker")).resolves.toBe(L("core.remote.nameTaken"));
      await expect(rename(" ")).resolves.toBe(
        L("core.remote.nameInvalid", { max: CONNECTION_LIMITS.name })
      );
      await expect(rename("Support desk")).resolves.toBe("ok");
      await expect(names()).resolves.toStrictEqual(["Support desk", "Tracker"]);
      // PostgreSQL and JavaScript lower this letter differently.
      const dotted = { ...asked, name: "TAKİP" };
      await s.connectors.connect(owner, dotted);
      await s.connectors.connect(owner, dotted);
      await expect(names()).resolves.toStrictEqual(
        expect.arrayContaining(["TAKİP", "TAKİP 2"])
      );
      await expect(rename("TAKİP")).resolves.toBe(L("core.remote.nameTaken"));
      // A number at its end would cut the emoji in half.
      const long = `${"a".repeat(CONNECTION_LIMITS.name - 3)}🚀`;
      await s.connectors.connect(owner, { ...asked, name: long });
      await s.connectors.connect(owner, { ...asked, name: long });
      await expect(names()).resolves.toStrictEqual(
        expect.arrayContaining([
          long,
          `${"a".repeat(CONNECTION_LIMITS.name - 3)} 2`,
        ])
      );
    }, 60_000);

    it("keeps nothing for an administrator suspended while the service answered", async () => {
      const fake = await service({ auth: { token: TOKEN } });
      const s = await server(fake);
      const admin = await s.joins("admin");
      let suspended: Promise<unknown> | undefined;
      fake.before = () => {
        suspended ??= s.admin.suspendPerson(owner, admin);
        return false;
      };
      const connecting = refusal(s.connectors.connect(admin, byToken(fake)));
      await expect(connecting).resolves.toBe("not-allowed");
      await suspended;
      await expect(s.connectors.list(owner)).resolves.toMatchObject({
        connections: [],
      });
    }, 60_000);

    it("keeps two installations apart, and holds a restored copy until it is checked", async () => {
      const fake = await service({ auth: { token: TOKEN } });
      const a = await server(fake);
      const b = await server(fake, { installation: beta });
      const other = new Pool(connection(beta, "admin"));
      try {
        const id = idOf(await a.connectors.connect(owner, byToken(fake)));
        await expect(b.connectors.list(owner)).resolves.toMatchObject({
          connections: [],
        });
        const { rows } = await sql.query("SELECT * FROM connectors");
        await other.query(
          "INSERT INTO connectors SELECT * FROM json_populate_record(NULL::connectors, $1)",
          [JSON.stringify(rows[0])]
        );
        const before = fake.asked.length;
        await expect(b.connectors.list(owner)).resolves.toMatchObject({
          connections: [{ state: "unreadable" }],
        });
        await expect(refusal(b.connectors.check(owner, id))).resolves.toBe(
          L("core.remote.unreadable")
        );
        expect(fake.asked).toHaveLength(before);

        await other.query("DELETE FROM connectors");
        const kept = idOf(await b.connectors.connect(owner, byToken(fake)));
        const agent = await b.agents.create(owner, {
          handle: "restored",
          name: "Restored",
        });
        const access = { agentId: agent.id, id: kept, level: "write" };
        await b.connectors.setAccess(owner, access);
        await reconcile(other, revocationsOf(beta), Date.now());
        await expect(b.connectors.list(owner)).resolves.toMatchObject({
          connections: [{ access: [], state: "review" }],
        });
        await b.connectors.check(owner, kept);
        await expect(b.connectors.list(owner)).resolves.toMatchObject({
          connections: [{ access: [], state: "ready" }],
        });
      } finally {
        await other.query("DELETE FROM connectors");
        await other.end();
      }
    }, 60_000);

    it("says a connector needs a new sign-in under another server key", async () => {
      const fake = await service({ auth: { token: TOKEN } });
      const before = await server(fake);
      const id = idOf(await before.connectors.connect(owner, byToken(fake)));
      const after = await server(fake, { serverKey: Buffer.alloc(32, 7) });
      await expect(after.connectors.list(owner)).resolves.toMatchObject({
        connections: [{ id, state: "unreadable" }],
      });
      // The address was sealed too, so this one is connected from the start.
      await expect(
        refusal(after.connectors.reconnect(owner, { id, token: TOKEN }))
      ).resolves.toBe(L("core.remote.unreadable"));
      await expect(refusal(after.connectors.remove(owner, id))).resolves.toBe(
        "ok"
      );

      // GitHub's address is the catalog's: a new token is enough.
      const agent = "github-agent";
      await sql.query(
        "INSERT INTO connectors (id, name, origin, auth, catalog, sealed, checked_at, created_at) VALUES ($1, 'GitHub', 'https://api.githubcopilot.com', 'token', 'github', 'unreadable', 1, 1)",
        [agent]
      );
      const asked: string[] = [];
      const pool = await startInstallation(alpha);
      pools.push(pool);
      const installation = new PostgresConnectors(pool, {
        callback: CALLBACK,
        fetch: async (url) => {
          asked.push(String(url));
          return await Promise.resolve(new Response(null, { status: 401 }));
        },
        internal: [],
        name: "PopOS",
        sealer: sealer(Buffer.alloc(32, 7), alpha.identity.id, "connectors v1"),
      });
      await expect(
        refusal(installation.reconnect(owner, { id: agent, token: TOKEN }))
      ).resolves.toBe(L("core.remote.unauthorized"));
      expect(asked[0]).toBe("https://api.githubcopilot.com/mcp/");
    }, 60_000);

    it("migrates an installation with agents, giving none of them anything", async () => {
      const { drop, pool } = await scratchDatabase(alpha, sql);
      try {
        const all = loadMigrations();
        await migrate(
          pool,
          all.filter((m) => m.version < MIGRATION)
        );
        await pool.query(
          "INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ('a', 'Old', 'old', 1, 1)"
        );
        await migrate(pool, all);
        const { rows } = await pool.query<{ found: string }>(
          "SELECT 'agent' AS found FROM agents UNION ALL SELECT 'connector' FROM connectors UNION ALL SELECT 'access' FROM connector_access"
        );
        expect(rows).toStrictEqual([{ found: "agent" }]);
      } finally {
        await drop();
      }
    }, 60_000);
  }
);
