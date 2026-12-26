// The owner's first minutes in the app's real page on the built server (out/),
// on PostgreSQL, in Chromium: from the first link to the first answer without
// opening a menu, put off and taken up again, on two devices at once, and never
// in front of anyone else. Whoever is invited is received by a card instead,
// with the agents that answer them. The AI provider is answered inside the server process
// by test/helpers/fake-ai-providers.ts, which refuses anything leaving the
// machine. Needs `npm run build`, Chromium (Playwright) and Docker: runs only
// with POSTGRES_PROOF=1. FIRST_SETUP_SHOTS=<folder> keeps pictures of the
// screens.

/* oxlint-disable no-await-in-loop -- one page, one size and theme after the other */
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { Pool } from "pg";
import { chromium } from "playwright";
import type { Browser, Locator, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresPeople } from "../src/core/postgres/people";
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

const PROOF = process.env.POSTGRES_PROOF === "1";
const REPO = path.join(import.meta.dirname, "..");
const BUILT = path.join(REPO, "out", "main", "server.js");
const FAKE = path.join(REPO, "test", "helpers", "fake-ai-providers.ts");
const ready =
  PROOF &&
  (process.env.GITHUB_ACTIONS === "true" ||
    (existsSync(BUILT) && existsSync(chromium.executablePath())));
const SHOTS = process.env.FIRST_SETUP_SHOTS ?? "";
// A fixture: no provider ever gave it.
const KEY = "fixture-anthropic-one-AA11";
const FIELD = ".composer__field textarea";
const DESKTOP = { height: 860, width: 1280 };
const PHONE = { height: 844, width: 390 };

const setup = (page: Page): Locator => page.locator(".first-setup");
const title = (page: Page, name: string): Locator =>
  page.getByRole("heading", { exact: true, level: 1, name });
const press = async (page: Page, name: string): Promise<void> => {
  await setup(page).getByRole("button", { name }).click();
};
const notice = (page: Page, text: string): Locator =>
  page.locator(".email-banner", { hasText: text });
// The network loses what the page asks for, as many times as said or until the
// returned function brings the file back. The route stays on: taking it off makes
// Playwright let go of a request on its way, which then gets to the context's
// route as well and fails there with "Route is already handled!".
const lose = async (
  page: Page,
  file: RegExp,
  times = Number.POSITIVE_INFINITY
): Promise<() => void> => {
  let left = times;
  await page.route(file, async (route) => {
    if (left > 0) {
      left -= 1;
      await route.abort("internetdisconnected");
    } else {
      await route.fallback();
    }
  });
  return () => {
    left = 0;
  };
};
const lost = (page: Page): Locator =>
  page.getByRole("alert").filter({ hasText: "Não deu pra abrir esta tela." });
const APP_PART = /\/Leve-[^/]*\.js$/u;
// Where src/renderer/public/lost-app.js counts.
const OPENING_TRIES = "tucano:opening-tries";
const JOB = "Oi, Ana. O que o primeiro agente vai fazer?";
const AI = "Quem vai falar com Nina?";

// Nothing goes past the side of the window, and no button touches it.
const fits = async (page: Page): Promise<void> => {
  await expect(
    page.evaluate(() =>
      [
        ...document.querySelectorAll(
          ".first-setup .btn, .agent-first .btn, .arrival-card .btn, [role=alert] .btn"
        ),
      ]
        .map((b) => b.getBoundingClientRect())
        .filter((r) => r.left < 8 || r.right > window.innerWidth - 8)
    )
  ).resolves.toStrictEqual([]);
  await expect(
    page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1
    )
  ).resolves.toBeTruthy();
};
// The same screen in both themes and both sizes.
const shots = async (page: Page, name: string): Promise<void> => {
  const size = page.viewportSize() ?? DESKTOP;
  for (const viewport of [DESKTOP, PHONE]) {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme });
      await fits(page);
      if (SHOTS !== "") {
        await page.screenshot({
          animations: "disabled",
          path: path.join(
            SHOTS,
            `${name}-${String(viewport.width)}-${colorScheme}.png`
          ),
        });
      }
    }
  }
  await page.setViewportSize(size);
  await page.emulateMedia({ colorScheme: "light" });
};

describe.skipIf(!ready)("the first setup in the browser on PostgreSQL", () => {
  let root = "";
  let db: ProofInstallation;
  let admin: Pool;
  let browser: Browser;
  let server: ChildProcess | undefined;
  let data = "";
  let revocations = "";
  let port = 0;
  let output = "";
  const errors: string[] = [];
  const url = (): string => `http://127.0.0.1:${port}`;

  const env = (): NodeJS.ProcessEnv => {
    const c = connection(db, "admin");
    const kept = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !(name.startsWith("TUCANO_") || name.endsWith("_API_KEY"))
      )
    );
    return {
      ...kept,
      TUCANO_DATA: data,
      TUCANO_DATABASE_URL: `postgres://${c.user}:${db.secrets.adminPassword}@${c.host}:${String(c.port)}/${c.database}`,
      TUCANO_HOST: "127.0.0.1",
      TUCANO_INSTALLATION_ID: db.identity.id,
      TUCANO_LOCALE: "pt",
      TUCANO_PORT: String(port),
      TUCANO_REVOCATIONS: revocations,
    };
  };
  const cli = (...args: string[]): string =>
    execFileSync(process.execPath, [BUILT, ...args], {
      encoding: "utf-8",
      env: env(),
      timeout: 60_000,
    });
  const start = async (): Promise<void> => {
    const from = output.length;
    const child = spawn(
      process.execPath,
      ["--import", pathToFileURL(FAKE).href, BUILT],
      { env: env(), stdio: ["ignore", "pipe", "pipe"] }
    );
    server = child;
    const keep = (d: Buffer): void => {
      output += d.toString();
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    await expect
      .poll(
        () => {
          if (child.exitCode !== null) {
            throw new Error(`The server did not start:\n${output}`);
          }
          return output.slice(from);
        },
        { timeout: 60_000 }
      )
      .toContain("Tucano server: http");
    expect(output.slice(from)).toContain("[test] simulated AI providers");
  };
  const stop = async (): Promise<void> => {
    if (server === undefined || server.exitCode !== null) {
      return;
    }
    const child = server;
    const exited = new Promise((resolve) => {
      child.once("exit", resolve);
    });
    child.kill("SIGTERM");
    await exited;
  };

  const open = async (viewport: typeof PHONE): Promise<Page> => {
    const context = await browser.newContext({
      locale: "pt-BR",
      reducedMotion: "reduce",
      serviceWorkers: "block",
      viewport,
    });
    await context.route("**/*", async (route) => {
      const ours = new URL(route.request().url()).origin === url();
      await (ours ? route.continue() : route.abort());
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (e) => errors.push(e.message));
    return page;
  };
  // The one-time link the server prints, opened on a device.
  const signIn = async (viewport: typeof PHONE): Promise<Page> => {
    const page = await open(viewport);
    const code =
      /\?code=(?<code>[\w-]+)/u.exec(cli("pair"))?.groups?.code ?? "";
    await page.goto(`${url()}/?code=${code}`);
    await Promise.all([
      page.waitForURL(`${url()}/`),
      page.locator('form[action="./pair"] button').click(),
    ]);
    return page;
  };
  const join = async (name: string): Promise<Page> => {
    const people = new PostgresPeople(admin);
    const team = await people.people();
    const owner = team.find((p) => p.role === "owner");
    if (owner === undefined) {
      throw new Error("The owner is missing");
    }
    const invite = await people.createInvite(owner, { role: "member" });
    const page = await open(PHONE);
    await page.goto(`${url()}/?invite=${invite.code}`);
    await page.locator("#name").fill(name);
    await Promise.all([
      page.waitForURL(`${url()}/`),
      page.locator('form[action="./join"] button').click(),
    ]);
    await page.locator(FIELD).waitFor();
    return page;
  };
  const agents = async (): Promise<string[]> => {
    const { rows } = await admin.query<{ name: string }>(
      "SELECT name FROM agents"
    );
    return rows.map((r) => r.name);
  };
  beforeAll(async () => {
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-first-ui-")), "proof");
    mkdirSync(root);
    const ground = ensureRoot(root);
    db = proofInstallation(
      ground.path,
      ground.id,
      "empty",
      { id: randomUUID(), port: await freePort() },
      {
        adminPassword: randomBytes(24).toString("hex"),
        appPassword: "",
        serverKey: randomBytes(32).toString("base64"),
      }
    );
    await ensureServer(db);
    admin = new Pool(connection(db, "admin"));
    admin.on("error", () => {});
    data = mkdtempSync(path.join(tmpdir(), "pg-first-ui-data-"));
    revocations = mkdtempSync(path.join(tmpdir(), "pg-first-ui-registry-"));
    writeFileSync(path.join(data, "server.key"), db.secrets.serverKey, {
      mode: 0o600,
    });
    port = await freePort();
    browser = await chromium.launch({ headless: true });
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
    await stop();
    await admin?.end();
    if (root !== "" && existsSync(path.join(root, "proof.json"))) {
      await cleanProof(root);
    }
    if (revocations !== "") {
      discardRevocations(revocations);
    }
  }, 120_000);

  it("takes the owner from the first link to the first answer", async () => {
    cli("owner", "Ana Ficticia");
    await start();
    const owner = await signIn(DESKTOP);
    await title(owner, JOB).waitFor();
    // Nothing of the app is behind it, and a screen reader starts at the title.
    await expect(owner.locator(".sidebar").count()).resolves.toBe(0);
    await expect(
      title(owner, JOB).evaluate((e) => e === document.activeElement)
    ).resolves.toBeTruthy();
    await shots(owner, "1-job");

    // Put off: the app opens, says what is missing, and remembers it.
    await press(owner, "Pular");
    await owner.locator(FIELD).waitFor();
    await notice(owner, "Falta criar o primeiro agente.").waitFor();
    await shots(owner, "2-skipped");
    await owner.reload();
    await owner.locator(FIELD).waitFor();
    await expect(setup(owner).count()).resolves.toBe(0);
    await notice(owner, "Falta criar")
      .getByRole("button", { name: "Continuar" })
      .click();
    await title(owner, JOB).waitFor();

    // Someone invited meanwhile goes to the conversation, never to the setup.
    const member = await join("Bruno Ficticio");
    await expect(setup(member).count()).resolves.toBe(0);
    await expect(member.locator(".email-banner").count()).resolves.toBe(0);
    // No agent answers them yet, and the card says who can do something about it.
    const card = member.getByRole("region", { name: "Boas-vindas, Bruno" });
    await card.getByText("Ainda não há agente que responda a você.").waitFor();
    await card
      .getByRole("button", { name: "Falar com Ana Ficticia" })
      .waitFor();
    await shots(member, "9-arrival-none");

    // The same step is open on the phone while the agent is made here, from the
    // keyboard: the third job, its own name, Enter.
    const phone = await signIn(PHONE);
    await title(phone, JOB).waitFor();
    const name = setup(owner).getByLabel("Nome do agente");
    await expect(name.inputValue()).resolves.toBe("Lia");
    await owner.keyboard.press("Tab");
    await owner.keyboard.press("ArrowDown");
    await owner.keyboard.press("ArrowDown");
    await expect(name.inputValue()).resolves.toBe("Nina");
    await owner.keyboard.press("Tab");
    // A name someone has is said here, and nothing is made.
    await name.fill("Ana Ficticia");
    await owner.keyboard.press("Enter");
    await setup(owner).getByRole("alert").waitFor();
    await expect(agents()).resolves.toStrictEqual([]);
    await shots(owner, "3-name-taken");
    await name.fill("Nina");
    await owner.keyboard.press("Enter");
    await title(owner, AI).waitFor();
    await title(phone, AI).waitFor();
    await expect(agents()).resolves.toStrictEqual(["Nina"]);

    // Both go on from the same place after a reload, with the same agent.
    await owner.reload();
    await phone.reload();
    await title(phone, AI).waitFor();
    await title(owner, AI).waitFor();
    // What a subscription doesn't do is on the screen before the choice.
    await setup(owner)
      .getByText("Nina não responde à equipe até você liberar a conta")
      .waitFor();
    await shots(owner, "4-ai");

    // The subscriptions open for "só eu". One style the network lost says so
    // over the question, and loading the page again brings them.
    const dialog = owner.getByRole("dialog");
    await lose(owner, /\/AiAccountDialog-[^/]*\.css$/u, 1);
    await owner.getByRole("radio", { name: "Só eu" }).check();
    await press(owner, "Continuar");
    await owner
      .getByRole("dialog", { name: "Adicionar uma conta de IA" })
      .filter({ has: lost(owner) })
      .waitFor();
    await expect(setup(owner).count()).resolves.toBe(1);
    expect(errors.splice(0)).toStrictEqual([
      expect.stringContaining("Unable to preload CSS"),
    ]);
    await shots(owner, "5-lost");
    // Another page with the same style has it, without loading the app again.
    await owner.keyboard.press("Escape");
    await press(owner, "Conectar depois");
    await owner.getByRole("button", { name: "Pessoas e papéis" }).click();
    await expect
      .poll(
        async () =>
          await owner
            .locator(".people-roles")
            .evaluate((e) => getComputedStyle(e).display)
      )
      .toBe("flex");
    await owner.locator(".sidebar").getByText("geral", { exact: true }).click();
    await notice(owner, "Nina ainda não responde: falta conectar uma IA.")
      .getByRole("button", { name: "Continuar" })
      .click();
    await owner.getByRole("radio", { name: "Só eu" }).check();
    await press(owner, "Continuar");
    await lost(owner).getByRole("button", { name: "Recarregar" }).click();
    // The page before is there until the server answers, the title too.
    await dialog.waitFor({ state: "detached" });
    await title(owner, AI).waitFor();
    errors.length = 0;
    await owner.getByRole("radio", { name: "Só eu" }).check();
    await press(owner, "Continuar");
    await dialog.getByRole("list").waitFor();
    // With the look it has in the people page, which was never opened here.
    // Closing them changes nothing.
    await expect(
      dialog
        .getByRole("list")
        .evaluate((e) => getComputedStyle(e).listStyleType)
    ).resolves.toBe("none");
    await shots(owner, "5-subscription");
    await owner.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await title(owner, AI).waitFor();

    // A phone drops the page while its owner signs in to an AI elsewhere.
    const dropped = await phone.context().newPage();
    await dropped.goto(url());
    await title(dropped, AI).waitFor();
    const { rows: dms } = await admin.query<{ id: string }>(
      "SELECT id FROM conversations WHERE kind = 'dm'"
    );
    expect(dms).toHaveLength(1);
    const address = `${url()}/#/c/${String(dms[0]?.id)}`;
    await dropped.waitForURL(address);
    await dropped.goto("about:blank");

    // Later is a way back too, and says what the agent lacks.
    await press(owner, "Conectar depois");
    await notice(owner, "Nina ainda não responde: falta conectar uma IA.")
      .getByRole("button", { name: "Continuar" })
      .click();
    await title(owner, AI).waitFor();

    // A key for the team, and the agent's conversation opens by itself.
    await owner.getByRole("radio", { name: "A equipe" }).check();
    await press(owner, "Continuar");
    await dialog.locator("select").selectOption("anthropic");
    await dialog.getByLabel("Chave de API").fill(KEY);
    await shots(owner, "6-key");
    await dialog.getByLabel("Chave de API").press("Enter");
    const questions = owner.getByRole("region", {
      name: "Comece por uma destas ou escreva a sua.",
    });
    await questions.waitFor();
    await expect(setup(owner).count()).resolves.toBe(0);
    await expect(owner.locator(".email-banner").count()).resolves.toBe(0);
    await shots(owner, "7-questions");
    // The phone leaves the setup on its own.
    await setup(phone).waitFor({ state: "detached" });
    // The page it dropped comes back to the agent's conversation, not to the app.
    await dropped.goto(address);
    await dropped
      .getByRole("region", { name: "Comece por uma destas ou escreva a sua." })
      .waitFor();

    // The card learns on its own that Nina answers now. Someone who closes it
    // doesn't see it again, and someone who writes doesn't either.
    const talk = card.getByRole("button", { name: "Conversar com Nina" });
    await talk.waitFor();
    await shots(member, "10-arrival");
    const other = await join("Clara Ficticia");
    const received = other.getByRole("region", { name: "Boas-vindas, Clara" });
    await received.getByRole("button", { name: "Fechar" }).click();
    await received.waitFor({ state: "detached" });
    await expect(
      other.locator(FIELD).evaluate((e) => e === document.activeElement)
    ).resolves.toBeTruthy();
    // The card goes before the server has kept it.
    await expect
      .poll(async () => {
        const { rows } = await admin.query<{ landed: boolean | null }>(
          "SELECT (prefs #> '{onboarding,guest,landed}')::boolean AS landed FROM people WHERE name = 'Clara Ficticia'"
        );
        return rows[0]?.landed;
      })
      .toBe(true);
    await other.reload();
    await other.locator(FIELD).waitFor();
    await expect(received.count()).resolves.toBe(0);

    await talk.focus();
    await member.keyboard.press("Enter");
    const asks = member.getByRole("region", {
      name: "Comece por uma destas ou escreva a sua.",
    });
    await asks.waitFor();
    await shots(member, "11-arrival-questions");
    const channel = async (): Promise<void> => {
      await member.getByRole("button", { name: "Abrir o menu" }).click();
      await member
        .locator(".app.is-nav-open .sidebar")
        .getByText("geral", { exact: true })
        .click();
      await member.getByPlaceholder("Mensagem em #geral").waitFor();
    };
    await channel();
    await talk.waitFor();
    await talk.click();
    await asks
      .getByRole("button", { name: "Monte uma lista para a primeira semana" })
      .click();
    await member.getByText("Claude (claude-sonnet-5-6) leu:").waitFor();
    await channel();
    await expect(card.count()).resolves.toBe(0);
    await member.reload();
    await member.locator(FIELD).waitFor();
    await expect(card.count()).resolves.toBe(0);

    await questions
      .getByRole("button", { name: "Monte uma lista para a primeira semana" })
      .click();
    await owner.getByText("Claude (claude-sonnet-5-6) leu:").waitFor();
    await expect(questions.count()).resolves.toBe(0);
    await shots(owner, "8-answer");

    // As full as the card gets, on short and narrow screens: it gives way to
    // the composer, and its last button is still reached.
    const long = "Maximiliana".repeat(5);
    await admin.query(
      "INSERT INTO agents (id, name, handle, role, created_at, updated_at) SELECT n, n, n, 'Atendimento', 2, 2 FROM unnest($1::text[]) n",
      [["caio", "davi", "lia"]]
    );
    await admin.query("UPDATE people SET name = $1 WHERE role = 'owner'", [
      long,
    ]);
    const crowded = await join("Duda Ficticia");
    const full = crowded.getByRole("region", { name: "Boas-vindas, Duda" });
    await full.getByRole("button", { name: "Conversar com lia" }).waitFor();
    for (const [width, height] of [
      [375, 553],
      [320, 568],
      [844, 390],
    ] as const) {
      await crowded.setViewportSize({ height, width });
      // The page takes a moment to follow the new size.
      await expect
        .poll(
          async () =>
            await crowded
              .locator(".composer")
              .evaluate(
                (e) => e.getBoundingClientRect().bottom <= window.innerHeight
              ),
          { message: `the composer at ${String(width)} by ${String(height)}` }
        )
        .toBeTruthy();
      await fits(crowded);
      await full.getByRole("button", { name: "Fechar" }).click({ trial: true });
      if (SHOTS !== "") {
        await crowded.screenshot({
          animations: "disabled",
          path: path.join(SHOTS, `12-full-${String(width)}.png`),
        });
      }
    }
    await admin.query("DELETE FROM agents WHERE name <> 'Nina'");

    // Over for good: the agent and the key may go, and it doesn't come back.
    await expect(agents()).resolves.toStrictEqual(["Nina"]);
    await admin.query("UPDATE agents SET archived_at = 1");
    await owner.reload();
    await owner.locator(".sidebar").waitFor();
    await expect(setup(owner).count()).resolves.toBe(0);
    expect(errors).toStrictEqual([]);
    expect(output).not.toContain(KEY);
  }, 240_000);

  it("gets the app's own styles when the network loses them for a while", async () => {
    const page = await signIn(DESKTOP);
    await page.locator(".sidebar").waitFor();
    const asked: string[] = [];
    page.on("request", (r) => {
      if (/\/index-[^/]*\.css$/u.test(r.url())) {
        asked.push(r.url());
      }
    });
    await lose(page, /\/index-[^/]*\.css$/u, 3);
    await page.reload();
    await expect
      .poll(
        async () =>
          await page
            .locator(".main")
            .evaluate((e) => getComputedStyle(e).display)
      )
      .toBe("flex");
    expect(asked).toHaveLength(4);
    expect(errors).toStrictEqual([]);
  }, 120_000);

  it("opens again on its own when the network loses a file of the app", async () => {
    const page = await signIn(DESKTOP);
    await page.locator(".sidebar").waitFor();
    // The browser keeps the file that does it: it is asked for by its content,
    // beside the page.
    const reopens = await page
      .locator('script[src*="lost-app"]')
      .getAttribute("src");
    expect(reopens).toMatch(/^\.\/lost-app\.js\?v=[0-9a-f]{16}$/u);
    const kept = await page.request.get(new URL(reopens ?? "", url()).href);
    expect(kept.headers()["cache-control"]).toBe(
      "private, max-age=31536000, immutable"
    );
    let opened = 0;
    page.on("request", (r) => {
      opened += r.isNavigationRequest() ? 1 : 0;
    });
    // One that the app's script imports: without it, none of the app runs.
    const bringBack = await lose(page, APP_PART);
    await page.reload();
    await expect.poll(() => opened).toBeGreaterThanOrEqual(3);
    await expect(page.locator(".sidebar").count()).resolves.toBe(0);
    bringBack();
    await page.locator(".sidebar").waitFor();
    await expect(
      page.evaluate((key) => sessionStorage.getItem(key), OPENING_TRIES)
    ).resolves.toBeNull();
    expect(errors).toStrictEqual([]);
  }, 120_000);

  it("says that it didn't open when a file of the app never comes", async () => {
    const page = await signIn(DESKTOP);
    await page.locator(".sidebar").waitFor();
    const bringBack = await lose(page, APP_PART);
    // It has already tried as many times as it does.
    await page.evaluate((key) => {
      sessionStorage.setItem(key, "5");
    }, OPENING_TRIES);
    await page.reload();
    const message = page
      .getByRole("alert")
      .filter({ hasText: "Não deu pra abrir a página." });
    await message.waitFor();
    await shots(page, "15-lost-app");
    bringBack();
    await page.keyboard.press("Tab");
    await expect(
      message
        .getByRole("button", { name: "Recarregar" })
        .evaluate((e) => e === document.activeElement)
    ).resolves.toBeTruthy();
    await page.keyboard.press("Enter");
    await page.locator(".sidebar").waitFor();
    expect(errors).toStrictEqual([]);
  }, 120_000);

  // Its styles come in the subscriptions' file, which it shares.
  it.each([
    ["script", /\/PeopleRoles-[^/]*\.js$/u],
    ["style", /\/AiAccountDialog-[^/]*\.css$/u],
  ])(
    "keeps the app when a page's %s doesn't arrive",
    async (kind, file) => {
      const page = await signIn(DESKTOP);
      const people = page.getByRole("button", { name: "Pessoas e papéis" });
      const bringBack = await lose(page, file);
      await people.click();
      await lost(page).waitFor();
      await shots(page, `13-lost-${kind}`);
      // The rest still works, and the way back to the page is the same.
      const channel = page
        .locator(".sidebar")
        .getByText("geral", { exact: true });
      await channel.click();
      await page.locator(FIELD).waitFor();
      await expect(lost(page).count()).resolves.toBe(0);
      await people.click();
      // Without network the app stays, says why on any screen, and starts over
      // once the server answers.
      await page.context().setOffline(true);
      await lost(page).getByRole("button", { name: "Recarregar" }).click();
      const waiting = page.getByText("Esperando o servidor responder.");
      await waiting.waitFor();
      await shots(page, `14-waiting-${kind}`);
      await channel.click();
      await page.locator(FIELD).waitFor();
      await expect(waiting.count()).resolves.toBe(1);
      await people.click();
      await page.context().setOffline(false);
      // The file is still lost, and it says so again instead of a blank page.
      await waiting.waitFor({ state: "detached" });
      await lost(page).waitFor();
      bringBack();
      // Behind a sign-in that sends elsewhere, asking alone never gets through.
      await page.route("**/", async (route) => {
        await (route.request().method() === "HEAD"
          ? route.fulfill({
              headers: { location: "https://sign-in.example/" },
              status: 302,
            })
          : route.fallback());
      });
      await lost(page).getByRole("button", { name: "Recarregar" }).click();
      await page.locator(".people-roles").waitFor();
      // What the page failed at is still heard by whoever listens to its errors.
      expect(errors.length).toBeGreaterThan(0);
      expect(
        errors
          .splice(0)
          .filter((e) => !/preload CSS|dynamically imported module/u.test(e))
      ).toStrictEqual([]);
    },
    120_000
  );
});
