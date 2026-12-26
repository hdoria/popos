// A person's preferences and first opening as the Android app asks for them: its own Store and Link, against the
// built server and a real PostgreSQL. A Link of the tests' own takes params this one leaves out, and answers what the
// server would refuse, so only this sees whether the two understand each other. The iPhone's Store sends the same.
// Needs `npm run build` and Docker: runs only with POSTGRES_PROOF=1.
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresPeople } from "../src/core/postgres/people";
import { lossyLine } from "./helpers/lossy-line";
import type { LossyLine } from "./helpers/lossy-line";
import { phoneApp } from "./helpers/phone-app";
import type { PhoneApp, PhoneStore } from "./helpers/phone-app";
import { waitFor } from "./helpers/postgres-page";
import {
  cleanProof,
  connection,
  discardRevocations,
  ensureRoot,
  ensureServer,
  freePort,
  proofInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const BUILT = path.join(import.meta.dirname, "..", "out", "main", "server.js");
const ready =
  process.env.POSTGRES_PROOF === "1" &&
  (process.env.GITHUB_ACTIONS === "true" || existsSync(BUILT));

// An AI service of the tests' own: without one, it isn't the pause that keeps the agents from answering.
const FAKE = path.join(import.meta.dirname, "helpers", "fake-openai.mjs");

const UNSURE =
  "A resposta do servidor não chegou, e não deu para saber se a configuração foi salva. Confira quando a conexão voltar.";

const PICTURE =
  "data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==";

const ROUNDS = 40;
// How dark each phone is stays on it.
const darkness = (): void => {
  // Not looked at.
};

describe.skipIf(!ready)("the phone's preferences on PostgreSQL", () => {
  let app: PhoneApp;
  let root = "";
  let db: ProofInstallation;
  let sql: Pool | undefined;
  let server: ChildProcess | undefined;
  let env: NodeJS.ProcessEnv = {};
  let origin = "";
  let revocations = "";
  let ownerKey = "";
  let ownerId = "";
  let line: LossyLine | undefined;
  const phones: PhoneStore[] = [];

  const serve = async (
    more: NodeJS.ProcessEnv = {},
    ...loaded: string[]
  ): Promise<void> => {
    const started = spawn(process.execPath, [...loaded, BUILT], {
      env: { ...env, ...more },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server = started;
    let said = "";
    const hear = (words: Buffer): void => {
      said += words.toString();
    };
    started.stdout.on("data", hear);
    started.stderr.on("data", hear);
    await waitFor(
      "the server to listen",
      () => {
        if (started.exitCode !== null) {
          throw new Error(`The server stopped:\n${said}`);
        }
        return said.includes("Tucano server: http");
      },
      60_000
    );
  };

  const stopServing = async (): Promise<void> => {
    if (server !== undefined && server.exitCode === null) {
      const gone = once(server, "exit");
      server.kill("SIGTERM");
      await gone;
    }
  };

  /** The app opened on one more phone, with this person's key. */
  const phone = async (key: string, by = origin): Promise<PhoneStore> => {
    const store = new app.Store(
      { id: randomUUID(), origin: by, pin: null },
      key
    );
    phones.push(store);
    store.start();
    await waitFor("the phone to be live", () => store.phase === "live");
    return store;
  };

  /** Someone an invite brought. */
  const joined = async (name: string): Promise<{ id: string; key: string }> => {
    if (sql === undefined) {
      throw new Error("the proof made no database");
    }
    const people = new PostgresPeople(sql);
    const invite = await people.createInvite(
      { id: ownerId },
      { role: "member" }
    );
    const person = await people.join(invite.code, name, Date.now());
    if ("error" in person) {
      throw new Error(person.error);
    }
    const saved = await sql.query<{ id: string }>(
      "SELECT id FROM people WHERE name = $1",
      [name]
    );
    return { id: saved.rows[0]?.id ?? "", key: person.key };
  };

  beforeAll(async () => {
    app = await phoneApp();
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-phone-")), "proof");
    mkdirSync(root);
    const made = ensureRoot(root);
    db = proofInstallation(
      made.path,
      made.id,
      "empty",
      { id: randomUUID(), port: await freePort() },
      {
        adminPassword: randomBytes(24).toString("hex"),
        appPassword: "",
        serverKey: randomBytes(32).toString("base64"),
      }
    );
    await ensureServer(db);
    const admin = connection(db, "admin");
    sql = new Pool(admin);
    sql.on("error", () => {
      // The container goes away before the pool does.
    });
    const data = mkdtempSync(path.join(tmpdir(), "pg-phone-data-"));
    revocations = mkdtempSync(path.join(tmpdir(), "pg-phone-registry-"));
    writeFileSync(path.join(data, "server.key"), db.secrets.serverKey, {
      mode: 0o600,
    });
    const port = await freePort();
    origin = `http://127.0.0.1:${String(port)}`;
    env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !/^TUCANO_|OPENAI|GEMINI/u.test(name)
        )
      ),
      TUCANO_DATA: data,
      TUCANO_DATABASE_URL: `postgres://${String(admin.user)}:${String(admin.password)}@${String(admin.host)}:${String(admin.port)}/${String(admin.database)}`,
      TUCANO_HOST: "127.0.0.1",
      TUCANO_INSTALLATION_ID: db.identity.id,
      TUCANO_INSTALLATION_NAME: "Empresa Ficticia",
      TUCANO_LOCALE: "pt",
      TUCANO_PORT: String(port),
      TUCANO_REVOCATIONS: revocations,
    };
    execFileSync(process.execPath, [BUILT, "owner", "Ana Ficticia"], {
      env,
      timeout: 60_000,
    });
    ownerKey = readFileSync(path.join(data, "owner.key"), "utf-8").trim();
    const owner = await sql.query<{ id: string }>(
      "SELECT id FROM people WHERE role = 'owner'"
    );
    ownerId = owner.rows[0]?.id ?? "";
    await serve();
  }, 300_000);

  afterAll(async () => {
    for (const store of phones) {
      store.stop();
    }
    await line?.close();
    await stopServing();
    await sql?.end();
    if (existsSync(path.join(root, "proof.json"))) {
      await cleanProof(root);
    }
    discardRevocations(revocations);
  }, 120_000);

  it("shows on one phone what the person changes on another", async () => {
    const one = await phone(ownerKey);
    const other = await phone(ownerKey);
    const before = other.settings;

    await one.setLook("dark", darkness);
    await one.setLanguage("en");
    await one.setMyName("Ana Trocada");
    await one.setMyPicture(PICTURE);
    await waitFor(
      "the other phone to follow",
      () =>
        other.theme === "dark" &&
        other.language === "en" &&
        other.me?.name === "Ana Trocada" &&
        other.me.picture === PICTURE
    );

    await other.setPaused(true);
    await waitFor("the pause to arrive", () => one.paused);
    await one.setPaused(false);
    await waitFor("the pause to end", () => !other.paused);

    // Taking the picture off is a call of its own, with nothing in it but that.
    await other.setMyPicture(null);
    await waitFor("the picture to go", () => one.me?.picture === null);

    // Changing one left the others. The installation is called after its owner until it has a name.
    expect([other.theme, other.language]).toStrictEqual(["dark", "en"]);
    expect(other.settings.raw).toStrictEqual({
      ...before.raw,
      language: "en",
      paused: false,
      theme: "dark",
      workspaceName: "Ana Trocada",
    });
    expect([one.problem, other.problem]).toStrictEqual([null, null]);
    const kept = await phone(ownerKey);
    expect([kept.theme, kept.language, kept.me?.name]).toStrictEqual([
      "dark",
      "en",
      "Ana Trocada",
    ]);
  }, 60_000);

  it("ends the same on every phone when they change it at once", async () => {
    const all = [
      await phone(ownerKey),
      await phone(ownerKey),
      await phone(ownerKey),
    ];
    const themes = ["dark", "light", "system"];
    // What a phone ends on by its own is there to stay: nothing else tells it the theme.
    const round = async (turn: number): Promise<void> => {
      await Promise.all(
        all.map(async (store, i) => {
          await store.setLook(themes[(turn + i) % 3] ?? "system", darkness);
        })
      );
      const saved = await sql?.query<{ theme: string }>(
        "SELECT prefs->>'theme' AS theme FROM people WHERE id = $1",
        [ownerId]
      );
      const theme = saved?.rows[0]?.theme;
      await waitFor(
        `every phone to end round ${String(turn)} on ${String(theme)}`,
        () => all.every((store) => store.theme === theme),
        5000
      );
    };
    for (let turn = 0; turn < ROUNDS; turn += 1) {
      // oxlint-disable-next-line no-await-in-loop -- the phones race inside a round, not the rounds
      await round(turn);
    }
    expect(all.map((store) => store.problem)).toStrictEqual([null, null, null]);
  }, 60_000);

  it("leaves a step of the opening when the answer is lost, and follows what the server kept", async () => {
    const lossy = await lossyLine(origin);
    try {
      const owner = await phone(ownerKey, lossy.origin);
      const { key } = await joined("Eva Ficticia");
      const member = await phone(key, lossy.origin);
      expect([owner.firstSetup?.later, member.arrival?.byId]).toStrictEqual([
        false,
        ownerId,
      ]);

      // The line comes back by itself: the server has it, and there is nothing to say.
      lossy.lose("putOffFirstSetup", false);
      await owner.leftStep("firstAgent", true);
      expect([owner.firstSetup?.later, owner.problem]).toStrictEqual([
        true,
        null,
      ]);
      await owner.request("putOffFirstSetup", { later: false });
      await owner.reload();
      expect(owner.firstSetup?.later).toBeFalsy();

      // It stays down: nobody knows, and the screen follows the server once it is back, with nothing asked again.
      lossy.lose("putOffFirstSetup", true);
      await owner.leftStep("firstAgent", true);
      expect(owner.problem).toBe(UNSURE);
      lossy.up();
      await waitFor(
        "the step put off",
        () => owner.firstSetup?.later === true && member.phase === "live"
      );

      lossy.lose("endArrival", true);
      await member.leftStep("team");
      expect(member.problem).toBe(UNSURE);
      lossy.up();
      await waitFor(
        "the arrival to end",
        () => member.arrival === null && owner.phase === "live"
      );
      expect(lossy.lost()).toBe(3);
      await owner.request("putOffFirstSetup", { later: false });
    } finally {
      await lossy.close();
    }
  }, 90_000);

  it("opens for the owner until there is a first agent", async () => {
    const one = await phone(ownerKey);
    expect(one.firstSetup).toStrictEqual({ agentId: null, later: false });
    await one.putOffFirstSetup();
    expect(one.problem).toBeNull();
    const later = await phone(ownerKey);
    expect(later.firstSetup).toStrictEqual({ agentId: null, later: true });
    const other = await phone(ownerKey);
    expect(other.lacksFirstAgent).toBeTruthy();

    const id = await later.createAgent(
      { ...app.newAgent, handle: "tuca", name: "Tuca" },
      false,
      true
    );
    expect(later.team).toContainEqual(
      expect.objectContaining({ id, name: "Tuca" })
    );
    const opened = await phone(ownerKey);
    expect(opened.firstSetup).toStrictEqual({ agentId: id, later: false });
    expect(opened.team.map((agent) => agent.id)).toContain(id);

    // The owner's other phone was at the same step: nothing is left to make or to put off there.
    await waitFor("the agent to arrive", () => !other.lacksFirstAgent);
    await other.leftStep("firstAgent", true);
    const twice = await other.createAgent(
      { ...app.newAgent, handle: "tuca-dois", name: "Tuca Dois" },
      false,
      true
    );
    expect([twice, other.team.length, other.problem]).toStrictEqual([
      id,
      1,
      null,
    ]);
    const still = await phone(ownerKey);
    expect(still.firstSetup).toStrictEqual({ agentId: id, later: false });
  }, 60_000);

  it("receives who an invite brought, once", async () => {
    const bia = await joined("Bia Ficticia");
    const one = await phone(bia.key);
    expect(one.firstSetup).toBeNull();
    expect(one.arrival?.byId).toBe(ownerId);
    await one.tellAbout("Bia Ficticia", "Cuida das vendas");
    await one.endArrival();
    expect(one.problem).toBeNull();
    const again = await phone(bia.key);
    expect(again.arrival).toBeNull();
    expect(again.me?.about).toBe("Cuida das vendas");
  }, 60_000);

  it("shows the pause to a member, as it changes and at opening", async () => {
    await stopServing();
    await serve(
      { TUCANO_OPENAI_API_KEY: "fixture-only-not-a-key" },
      "--import",
      FAKE
    );
    const owner = await phone(ownerKey);
    const [agent] = owner.team;
    if (agent === undefined) {
      throw new Error("the owner has no agent");
    }
    const { key } = await joined("Caio Ficticio");
    const member = await phone(key);
    await member.request("openDm", { agentId: agent.id });
    const direct = (store: PhoneStore): string =>
      store.conversations.find((c) => !c.isChannel && c.name === agent.id)
        ?.id ?? "";
    await waitFor("the conversation", () => direct(member) !== "");
    const said = (store: PhoneStore): boolean[] => [
      store.isAdmin,
      store.paused,
      store.pausedOver(direct(store), null),
      store.saysPaused,
    ];
    expect(said(member)).toStrictEqual([false, false, false, false]);

    await owner.setPaused(true);
    await waitFor("the pause to arrive", () => member.paused);
    expect(said(member)).toStrictEqual([false, true, true, true]);
    const opened = await phone(key);
    expect(said(opened)).toStrictEqual([false, true, true, true]);

    await owner.setPaused(false);
    await waitFor("the pause to end", () => !member.paused && !opened.paused);
    expect(said(member)).toStrictEqual([false, false, false, false]);
    const again = await phone(key);
    expect(said(again)).toStrictEqual([false, false, false, false]);
  }, 60_000);

  it("ends on what the server has when an answer is lost, and says no refusal", async () => {
    line = await lossyLine(origin);
    const { id, key } = await joined("Davi Ficticio");
    const member = await phone(key, line.origin);
    const saved = async (): Promise<unknown[]> => {
      const row = await sql?.query<{ about: string; language: string }>(
        "SELECT about, prefs->>'language' AS language FROM people WHERE id = $1",
        [id]
      );
      return [row?.rows[0]?.language, row?.rows[0]?.about];
    };

    // The line falls and comes back by itself: the app reads the server again, and has nothing to say.
    line.lose("setMyLanguage", false);
    await member.setLanguage("en");
    expect([member.language, member.problem]).toStrictEqual(["en", null]);
    line.lose("setMyName", false);
    await member.tellAbout("Davi Ficticio", "Cuida das compras");
    expect([member.me?.about, member.problem]).toStrictEqual([
      "Cuida das compras",
      null,
    ]);
    await expect(saved()).resolves.toStrictEqual(["en", "Cuida das compras"]);

    // It stays down: nobody knows, until the server is read.
    line.lose("setMyLanguage", true);
    await member.setLanguage("pt");
    expect([member.language, member.problem]).toStrictEqual(["pt", UNSURE]);
    line.up();
    await waitFor("the line to come back", () => member.phase === "live");
    await member.reload();
    expect(member.language).toBe("pt");
    await expect(saved()).resolves.toStrictEqual(["pt", "Cuida das compras"]);

    // An administrator's pause goes the same way.
    const owner = await phone(ownerKey, line.origin);
    line.lose("pauseAgents", false);
    await owner.setPaused(true);
    expect([owner.paused, owner.problem]).toStrictEqual([true, null]);
    await waitFor("the member to see it", () => member.paused);
    await owner.setPaused(false);
    await waitFor("the member to see it end", () => !member.paused);
    expect(line.lost()).toBe(4);
  }, 90_000);
});
