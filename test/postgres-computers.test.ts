// Where the agents of an installation on PostgreSQL run code (docs/adr/0016):
// who may connect a computer, that its key is nowhere in sight, who may have an
// agent use one, and that a no given halfway ends it. The link and the HTTP
// door are the real ones, and the boxes only objects. Real PostgreSQL in
// Docker: only with POSTGRES_PROOF=1.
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
import { PostgresComputers } from "../src/core/postgres/computers";
import { PostgresPeople } from "../src/core/postgres/people";
import { reconcile } from "../src/core/postgres/restore";
import { PostgresTeamHistory } from "../src/core/postgres/team-history";
import { Runners } from "../src/core/runners/runners.ts";
import { JobError } from "../src/runner/wire.ts";
import { AdministrationRefusal } from "../src/shared/administration";
import { COMPUTER_LIMITS } from "../src/shared/computers";
import { L } from "../src/shared/lang";
import { FakeBox } from "./helpers/fake-box";
import { noPrograms } from "./helpers/fake-claude";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";
import { runnerDoor } from "./helpers/runner-door";
import type { RunnerDoor } from "./helpers/runner-door";

const SERVER = "https://popos.example";
const { member, owner } = FIXTURE;

// What came of it: "ok", the refusal's code, or its words.
async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    if (error instanceof AdministrationRefusal || error instanceof JobError) {
      return error.code;
    }
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

const run = (command: string) => ({ command, output: 1000, timeoutMs: 60_000 });

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "agent computers on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let sql: Pool;
    let root = "";
    let pool: Pool;
    let admin: PostgresAdministration;
    let agents: ReturnType<typeof agentChat>["agents"];
    let replies: ReturnType<typeof agentChat>["replies"];
    let computers: PostgresComputers;
    let runners: Runners;
    let door: RunnerDoor;
    let joined = 0;

    // A computer added here, whose link came in.
    const connected = async (
      name: string,
      boxes = [new FakeBox("1")]
    ): Promise<{ boxes: FakeBox[]; id: string; key: string }> => {
      const { id, key } = await computers.add(owner, name);
      door.link(key, boxes);
      await vi.waitFor(() => {
        expect(runners.line(id).free("code")).toBe(boxes.length);
      });
      return { boxes, id, key };
    };
    const joins = async (role: "admin" | "member"): Promise<string> => {
      const { code } = await admin.createInvite(owner, { role });
      const out = await new PostgresPeople(pool).join(
        code,
        `Fictional ${(joined += 1)}`
      );
      if ("error" in out) {
        throw new Error(out.error);
      }
      return out.person.id;
    };
    // A person whose role lets them have an agent run code.
    const holder = async (): Promise<{ person: string; role: string }> => {
      const person = await joins("member");
      const { role } = await admin.createRole(owner, {
        name: `Analysts ${joined}`,
        permissions: ["use_computers"],
      });
      const change = { add: [role.id], remove: [] };
      await admin.changePersonRoles(owner, person, change);
      return { person, role: role.id };
    };
    const agent = async (allowed: boolean): Promise<string> => {
      const handle = `calc${(joined += 1)}`;
      const { id } = await agents.create(owner, { handle, name: handle });
      if (allowed) {
        await computers.setAccess(owner, { agentId: id, allowed });
      }
      return id;
    };
    // Its own list of addresses, or any address when there is none.
    const allow = async (domains?: string[]): Promise<void> => {
      await sql.query("DELETE FROM allowed_destinations");
      if (domains !== undefined) {
        await sql.query(
          "INSERT INTO allowed_destinations (restricted, domains, revision) VALUES (true, $1, 1)",
          [JSON.stringify(domains)]
        );
      }
    };
    const refusals = async (): Promise<unknown[]> => {
      const { rows } = await sql.query<{ detail: string }>(
        "SELECT detail::text AS detail FROM activity WHERE kind = 'destination.refused' ORDER BY at, detail"
      );
      return rows.map(({ detail }): unknown => JSON.parse(detail));
    };
    const opened = async (o?: { network: boolean }) => {
      const { boxes } = await connected("Main");
      const agentId = await agent(true);
      const { person, role } = await holder();
      const open = await computers.open({ agentId, personId: person }, o);
      const box = boxes.find(({ env }) => env !== undefined);
      if (box === undefined) {
        throw new Error("No box is open");
      }
      return { agentId, box, open, person, role };
    };

    beforeAll(async () => {
      process.env.TUCANO_LOCALE = "en";
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-pc-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
    }, 300_000);

    beforeEach(async () => {
      pool = await startInstallation(alpha);
      runners = new Runners();
      computers = new PostgresComputers(pool, { runners, server: SERVER });
      admin = new PostgresAdministration(pool);
      const serverKey = Buffer.from(alpha.secrets.serverKey, "base64");
      ({ agents, replies } = agentChat(pool, {
        deliver: () => {},
        revocations: revocationsOf(alpha),
        service: new PostgresAiConnections(pool, {
          env: {},
          keys: aiKeys(serverKey, alpha.identity.id),
          programs: noPrograms(),
        }),
      }));
      door = await runnerDoor(computers, runners);
    });

    afterEach(async () => {
      await door.close();
      await sql.query("DELETE FROM runners");
      await sql.query("DELETE FROM computer_access");
      await sql.query("DELETE FROM agent_pause");
      await sql.query("DELETE FROM activity WHERE kind LIKE 'computer.%'");
      await pool.end();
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

    it("lets only the owner and administrators see or change them", async () => {
      const { id } = await computers.add(owner, "Main");
      const agentId = await agent(false);
      const everyone = (by: string) => [
        computers.list(by),
        computers.add(by, `Of ${by}`),
        computers.setAccess(by, { agentId, allowed: true }),
        computers.check(by, id),
        computers.remove(by, id),
      ];
      // Using one is not managing them.
      const { person } = await holder();
      const refused = await Promise.all(
        [member, person].flatMap(everyone).map(outcome)
      );
      expect(new Set(refused)).toStrictEqual(new Set(["not-allowed"]));
      const { runners: left } = await computers.list(owner);
      expect(left.map((r) => r.name)).toStrictEqual(["Main"]);

      const by = await joins("admin");
      await computers.setAccess(by, { agentId, allowed: true });
      await computers.add(by, "Second");
      await computers.remove(by, id);
      const view = await computers.list(by);
      expect(view.agents).toStrictEqual([agentId]);
      expect(view.runners).toMatchObject([
        { connected: false, name: "Second", ready: 0, refused: 0, silent: 0 },
      ]);
      expect(view.server).toBe(SERVER);
      expect(view.reaches).toBeTruthy();
    }, 60_000);

    it("says a key once and keeps only what proves it", async () => {
      const { boxes, id, key } = await connected("Main");
      const { rows } = await sql.query("SELECT * FROM runners");
      expect(rows).toHaveLength(1);
      const history = await new PostgresTeamHistory(pool).activity(owner, {});
      const { rows: activity } = await sql.query("SELECT * FROM activity");
      const seen = JSON.stringify([
        rows,
        history,
        activity,
        await computers.list(owner),
      ]);
      expect(seen).not.toContain(key);
      await expect(computers.runnerOf(key)).resolves.toBe(id);
      await expect(computers.runnerOf(`${key}x`)).resolves.toBeUndefined();

      // Removed, the key opens nothing and its link closes what it had.
      await computers.remove(owner, id);
      await expect(computers.runnerOf(key)).resolves.toBeUndefined();
      expect(runners.line(id).connected).toBeFalsy();
      expect(boxes[0]?.env).toBeUndefined();
      await expect(outcome(computers.remove(owner, id))).resolves.toBe(
        "not-found"
      );
    }, 60_000);

    it("refuses a name that is empty, too long or taken, and one too many", async () => {
      const { name: max, runners: most } = COMPUTER_LIMITS;
      const wrong = L("core.computers.nameInvalid", { max });
      await expect(
        Promise.all(
          ["  ", "x".repeat(max + 1), 7, undefined].map(
            async (typed) => await outcome(computers.add(owner, typed))
          )
        )
      ).resolves.toStrictEqual([wrong, wrong, wrong, wrong]);
      await computers.add(owner, "Main");
      await expect(outcome(computers.add(owner, "MAIN"))).resolves.toBe(
        L("core.computers.nameTaken")
      );
      // Together, so what stops the last one is the lock and not the order.
      const asked = await Promise.all(
        Array.from(
          { length: most },
          async (_, n) => await outcome(computers.add(owner, `More ${n}`))
        )
      );
      expect(asked.toSorted()).toStrictEqual(
        [
          ...Array.from({ length: most - 1 }, () => "ok"),
          L("core.computers.tooMany", { max: most }),
        ].toSorted()
      );
      await expect(
        outcome(
          computers.setAccess(owner, { agentId: "nobody", allowed: true })
        )
      ).resolves.toBe(L("core.remote.agentGone"));
      const agentId = await agent(false);
      await expect(
        outcome(computers.setAccess(owner, { agentId, allowed: "yes" }))
      ).resolves.toBe("invalid");
    }, 60_000);

    it("tests a computer the whole way, and says what is wrong with it", async () => {
      const { id } = await computers.add(owner, "Away");
      await expect(outcome(computers.check(owner, id))).resolves.toBe(
        L("core.computers.away")
      );
      const main = await connected("Main");
      const [box] = main.boxes;
      if (box === undefined) {
        throw new Error("No box");
      }
      // It answers, but not with what the code should write.
      await expect(outcome(computers.check(owner, main.id))).resolves.toBe(
        L("core.computers.failed")
      );
      await vi.waitFor(() => {
        expect(runners.line(main.id).free("code")).toBe(1);
      });
      box.writes = "42\n";
      await expect(outcome(computers.check(owner, main.id))).resolves.toBe(
        "ok"
      );
      await vi.waitFor(() => {
        expect(box.env).toBeUndefined();
      });
      box.leak = { interfaces: ["lo", "eth0"] };
      await vi.waitFor(() => {
        expect(runners.line(main.id).free("code")).toBe(1);
      });
      await expect(outcome(computers.check(owner, main.id))).resolves.toBe(
        L("core.computers.unsafe")
      );
      expect(box.env).toBeUndefined();
    }, 60_000);

    it("opens one only for a person who may, with an agent that may, while agents work", async () => {
      const { boxes } = await connected("Main");
      const { person: personId, role } = await holder();
      const agentId = await agent(true);
      const other = await agent(false);
      // Its link opened it to check it.
      const before = boxes[0]?.opened.length;
      const refused: string[] = [];
      for (const who of [
        { agentId, personId: member },
        { agentId: other, personId },
        { agentId, personId: "nobody" },
        { agentId: "nobody", personId },
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one at a time for each person
        refused.push(await outcome(computers.open(who)));
      }
      expect(refused).toStrictEqual([
        "not-allowed",
        "not-allowed",
        "not-allowed",
        "not-allowed",
      ]);
      expect(boxes[0]?.opened).toHaveLength(before ?? 0);

      const open = await computers.open({ agentId, personId });
      const sheet = Buffer.from("a;b\n1;2\n");
      await open.put("sheet.csv", sheet);
      await expect(open.run(run("hello"))).resolves.toMatchObject({
        stdout: "hello",
      });
      const back = await open.get("sheet.csv", 100);
      expect(Buffer.from(back)).toStrictEqual(sheet);
      const { rows } = await sql.query(
        "SELECT person_id, detail, target FROM activity WHERE kind = 'computer.used'"
      );
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toMatch(/sheet|hello/u);
      open.close();
      await expect(outcome(open.run(run("again")))).resolves.not.toBe("ok");

      // Each of these takes it back.
      await admin.changePersonRoles(owner, personId, {
        add: [],
        remove: [role],
      });
      await expect(
        outcome(computers.open({ agentId, personId }))
      ).resolves.toBe("not-allowed");
      await replies.pause(owner, true);
      await expect(
        outcome(computers.open({ agentId, personId: owner }))
      ).resolves.toBe("not-allowed");
    }, 60_000);

    it("opens none for whoever gave up before it opened", async () => {
      const { boxes } = await connected("Main");
      const agentId = await agent(true);
      const before = boxes[0]?.opened.length;
      const who = { agentId, personId: owner };
      const signal = AbortSignal.abort();
      await expect(outcome(computers.open(who, { signal }))).resolves.toBe(
        "not-allowed"
      );
      expect(boxes[0]?.opened).toHaveLength(before ?? -1);
    }, 60_000);

    it("refuses the next step once the agent may no longer use it", async () => {
      const { boxes } = await connected("Main");
      const agentId = await agent(true);
      const open = await computers.open({ agentId, personId: owner });
      await computers.setAccess(owner, { agentId, allowed: false });
      await expect(outcome(open.run(run("hello")))).resolves.toBe(
        "not-allowed"
      );
      await vi.waitFor(() => {
        expect(boxes[0]?.env).toBeUndefined();
      });
    }, 60_000);

    it("ends what is running when the person loses the permission", async () => {
      const { boxes } = await connected("Main");
      const agentId = await agent(true);
      const { person: personId, role } = await holder();
      const open = await computers.open({ agentId, personId });
      const running = outcome(open.run(run("wait")));
      // Not refused at the door: it was already going on.
      await vi.waitFor(() => {
        expect(boxes[0]?.busy).toBeTruthy();
      });
      await admin.changePersonRoles(owner, personId, {
        add: [],
        remove: [role],
      });
      await expect(running).resolves.toBe("not-allowed");
      await vi.waitFor(() => {
        expect(boxes[0]?.env).toBeUndefined();
      });
    }, 60_000);

    it("ends between two steps when the agent may no longer use it", async () => {
      const { boxes } = await connected("Main");
      const agentId = await agent(true);
      const open = await computers.open({ agentId, personId: owner });
      await open.run(run("hello"));
      await computers.setAccess(owner, { agentId, allowed: false });
      // No step comes to be refused.
      await vi.waitFor(
        () => {
          expect(boxes[0]?.env).toBeUndefined();
        },
        { timeout: 15_000 }
      );
      await expect(outcome(open.run(run("hello")))).resolves.toBe(
        "not-allowed"
      );
    }, 60_000);

    it("keeps an agent in test to whoever manages agents", async () => {
      await connected("Main");
      const { person: personId } = await holder();
      const handle = `calc${(joined += 1)}`;
      const { id: agentId } = await agents.create(owner, {
        handle,
        name: handle,
        testing: true,
      });
      await computers.setAccess(owner, { agentId, allowed: true });
      await expect(
        outcome(computers.open({ agentId, personId }))
      ).resolves.toBe("not-allowed");
      const open = await computers.open({ agentId, personId: owner });
      open.close();
    }, 60_000);

    it("ends what is running when the computer is removed", async () => {
      const { boxes, id } = await connected("Main");
      const agentId = await agent(true);
      const open = await computers.open({ agentId, personId: owner });
      const running = outcome(open.run(run("wait")));
      await vi.waitFor(() => {
        expect(boxes[0]?.busy).toBeTruthy();
      });
      await computers.remove(owner, id);
      // Asked for again, what is known of it would come back empty and stay.
      const asked = vi.spyOn(runners, "line");
      await expect(running).resolves.not.toBe("ok");
      await expect(outcome(open.run(run("hello")))).resolves.toBe(
        "not-allowed"
      );
      open.close();
      expect(asked).not.toHaveBeenCalledWith(id);
      asked.mockRestore();
      await vi.waitFor(() => {
        expect(boxes[0]?.env).toBeUndefined();
      });
    }, 60_000);

    it("looks for room in another computer, and says when there is none", async () => {
      const agentId = await agent(true);
      const who = { agentId, personId: owner };
      await expect(outcome(computers.open(who))).resolves.toBe("away");
      // The first one asked, which is not closed when its turn comes.
      const [broken, sound] = [new FakeBox("1"), new FakeBox("1")];
      await connected("One", [broken]);
      await connected("Two", [sound]);
      broken.leak = { interfaces: ["lo", "eth0"] };
      const open = await computers.open(who);
      await expect(open.run(run("hello"))).resolves.toMatchObject({
        stdout: "hello",
      });
      expect(broken.env).toBeUndefined();
      expect(sound.env).toBeDefined();
      const other = await holder();
      await expect(
        outcome(computers.open({ agentId, personId: other.person }))
      ).resolves.not.toBe("ok");
      open.close();
    }, 60_000);

    it("opens one at a time for each person, even when asked at once", async () => {
      await connected("Main", [new FakeBox("1"), new FakeBox("2")]);
      const agentId = await agent(true);
      const { person } = await holder();
      const mine = { agentId, personId: owner };
      const [first, second] = await Promise.allSettled([
        computers.open(mine),
        computers.open(mine),
      ]);
      expect(second).toMatchObject({
        reason: { name: "OneEachError" },
        status: "rejected",
      });
      if (first.status === "rejected") {
        throw new Error("The first one opens");
      }
      const theirs = await computers.open({ agentId, personId: person });
      first.value.close();
      const again = await computers.open(mine);
      again.close();
      theirs.close();
    }, 60_000);

    it("holds the next one a person opens when the last ended by itself", async () => {
      const gone = await connected("Main");
      const agentId = await agent(true);
      const mine = { agentId, personId: owner };
      const first = await computers.open(mine);
      await connected("Second", [new FakeBox("1"), new FakeBox("2")]);
      await computers.remove(owner, gone.id);
      const second = await computers.open(mine);
      // Closed only now, it leaves the other alone.
      first.close();
      await expect(computers.open(mine)).rejects.toMatchObject({
        name: "OneEachError",
      });
      second.close();
      const third = await computers.open(mine);
      third.close();
    }, 60_000);

    it("refuses what the computer would not take, and goes on", async () => {
      await connected("Main");
      const agentId = await agent(true);
      const open = await computers.open({ agentId, personId: owner });
      const long = "x".repeat(70_000);
      await expect(outcome(open.run(run(long)))).resolves.toBe("invalid");
      await expect(outcome(open.run(run("hello")))).resolves.toBe("ok");
      open.close();
    }, 60_000);

    it("tells the history who did what, with no content", async () => {
      const { id } = await connected("Main");
      const agentId = await agent(true);
      const open = await computers.open({ agentId, personId: owner });
      await open.run(run("secret sums"));
      open.close();
      // The same choice again is not news.
      await computers.setAccess(owner, { agentId, allowed: true });
      await computers.setAccess(owner, { agentId, allowed: false });
      await computers.remove(owner, id);
      const page = await new PostgresTeamHistory(pool).activity(owner, {
        kind: "computer",
      });
      // In no order: two of the same millisecond come in either.
      expect(page.map((e) => e.kind).toSorted()).toStrictEqual([
        "computer.access",
        "computer.access",
        "computer.connected",
        "computer.removed",
        "computer.used",
      ]);
      expect(JSON.stringify(page)).not.toContain("secret sums");
    }, 60_000);

    describe("with a network", () => {
      // 403: refused. 502: it was let through, and the name leads nowhere.
      const NOWHERE = "nobody.invalid";

      afterEach(async () => {
        await allow();
        await sql.query("DELETE FROM activity WHERE kind LIKE 'destination.%'");
      });

      it("has none unless it is asked for", async () => {
        const { box, open } = await opened();
        expect(box.network).toBeFalsy();
        await expect(outcome(open.run(run("hello")))).resolves.toBe("ok");
        open.close();
      }, 60_000);

      it("goes to any place of the web, and to no other port", async () => {
        const { box, open } = await opened({ network: true });
        await expect(box.wants(`${NOWHERE}:443`)).resolves.toBe("502");
        await expect(box.wants(`${NOWHERE}:80`)).resolves.toBe("502");
        await expect(box.wants(`${NOWHERE}:22`)).resolves.toBe("403");
        await expect(box.wants("10.0.0.7:443")).resolves.toBe("403");
        const { refused } = await open.run(run("hello"));
        expect(refused).toStrictEqual([
          { place: `${NOWHERE}:22`, why: "port" },
          { place: "10.0.0.7", why: "inside" },
        ]);
        // The history is told of the installation's own rule, and only of it.
        await expect(refusals()).resolves.toStrictEqual([]);
        open.close();
      }, 60_000);

      it("goes only where the list says, and the history has each place once", async () => {
        await allow(["one.invalid", "two.invalid:22"]);
        const { box, open } = await opened({ network: true });
        await expect(box.wants("one.invalid:443")).resolves.toBe("502");
        await expect(box.wants("two.invalid:22")).resolves.toBe("502");
        await expect(box.wants("one.invalid:22")).resolves.toBe("403");
        await expect(box.wants("other.invalid:443")).resolves.toBe("403");
        await expect(box.wants("other.invalid:443")).resolves.toBe("403");
        const { refused } = await open.run(run("hello"));
        expect(refused).toStrictEqual([
          { place: "one.invalid:22", why: "list" },
          { place: "other.invalid", why: "list" },
        ]);
        const told = await refusals();
        expect(told).toHaveLength(2);
        expect(told).toStrictEqual([
          expect.objectContaining({ destination: "one.invalid:22" }),
          expect.objectContaining({ destination: "other.invalid" }),
        ]);
        // What is in the list now, not when it was opened.
        await allow([]);
        await expect(box.wants("one.invalid:443")).resolves.toBe("403");
        open.close();
      }, 60_000);

      it("fills no history, however many places a script tries", async () => {
        await allow([]);
        const { box, open } = await opened({ network: true });
        for (let n = 0; n < 15; n += 1) {
          // oxlint-disable-next-line no-await-in-loop -- one after the other
          await expect(box.wants(`n${n}.invalid:443`)).resolves.toBe("403");
        }
        await expect(refusals()).resolves.toHaveLength(10);
        open.close();
      }, 60_000);

      it("ends when who asked may no longer have an agent run code", async () => {
        const { box, open, person, role } = await opened({ network: true });
        const change = { add: [], remove: [role] };
        await admin.changePersonRoles(owner, person, change);
        // Whichever comes first, the answer or the end of the environment.
        const got = await box.wants(`${NOWHERE}:443`);
        expect(["", "502"]).toContain(got);
        expect(open.isOpen).toBeFalsy();
        await vi.waitFor(() => {
          expect(box.env).toBeUndefined();
        });
      }, 60_000);
    });

    it("goes with the agent, and comes back empty from a copy", async () => {
      const agentId = await agent(true);
      const kept = await agent(true);
      await computers.add(owner, "Main");
      await agents.archive(owner, agentId, true);
      await agents.delete(owner, agentId);
      const { agents: left } = await computers.list(owner);
      expect(left).toStrictEqual([kept]);
      await reconcile(pool, revocationsOf(alpha), Date.now());
      const { rows } = await sql.query(
        "SELECT (SELECT count(*) FROM runners)::int AS runners, (SELECT count(*) FROM computer_access)::int AS access"
      );
      expect(rows).toStrictEqual([{ access: 0, runners: 0 }]);
    }, 60_000);
  }
);
