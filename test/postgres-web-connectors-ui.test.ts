// The connectors in the app's real page on the built server (out/), on
// PostgreSQL, in Chromium: the owner connects one through the service's own
// sign-in page and one by token, gives an agent access, checks, renames, signs
// in again and removes; a member sees none of it. The service is a server of
// the test's own (test/helpers/fake-remote-mcp.ts), inside the network, which
// the operator's variable allows. Needs `npm run build`, Chromium (Playwright)
// and Docker: runs only with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one page, one width after the other */
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { chromium } from "playwright";
import type { Browser, Locator, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresPeople } from "../src/core/postgres/people";
import { signInReturnLink } from "../src/shared/sign-in-return";
import { fakeRemote } from "./helpers/fake-remote-mcp";
import type { FakeRemote } from "./helpers/fake-remote-mcp";
import { skipFirstSetup } from "./helpers/first-setup";
import { makeAgent } from "./helpers/make-agent";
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

declare global {
  interface Window {
    // The test's own ear in the page.
    heard: (text: string) => Promise<void>;
  }
}

const PROOF = process.env.POSTGRES_PROOF === "1";
const REPO = path.join(import.meta.dirname, "..");
const BUILT = path.join(REPO, "out", "main", "server.js");
const ready =
  PROOF &&
  (process.env.GITHUB_ACTIONS === "true" ||
    (existsSync(BUILT) && existsSync(chromium.executablePath())));
const FIELD = ".composer__field textarea";
// Where the pictures of the screens go, when asked; nothing is written
// otherwise.
const SHOTS = process.env.CONNECTORS_UI_SHOTS ?? "";
// A fixture: no service ever gave it.
const TOKEN = "fixture-service-token-EE55";
const TOOLS = [
  {
    annotations: { readOnlyHint: true },
    description: "Procura tarefas por texto, responsável ou estado.",
    name: "search_issues",
  },
  {
    annotations: { readOnlyHint: true },
    description: "Lê uma tarefa com seus comentários.",
    name: "get_issue",
  },
  { description: "Cria uma tarefa num projeto.", name: "create_issue" },
];

const shot = async (page: Page, name: string): Promise<void> => {
  if (SHOTS !== "") {
    await page.screenshot({
      animations: "disabled",
      path: path.join(SHOTS, `${name}.png`),
    });
  }
};
const fits = async (page: Page): Promise<boolean> =>
  await page.evaluate(
    () =>
      document.documentElement.scrollWidth <= window.innerWidth + 1 &&
      ![...document.querySelectorAll("[role=dialog], [role=dialog] *")].some(
        (e) => e.getBoundingClientRect().right > window.innerWidth + 1
      )
  );
const card = (page: Page): Locator =>
  page.locator(".card").filter({
    has: page.getByRole("heading", { exact: true, name: "Conectores" }),
  });
const openPeople = async (page: Page): Promise<void> => {
  await page.getByRole("button", { name: "Pessoas e papéis" }).click();
  await page.getByRole("heading", { name: "Seu acesso" }).waitFor();
};
const row = (page: Page, name: string): Locator =>
  page.locator("[data-connection]", { hasText: name });
const manage = async (page: Page, name: string): Promise<void> => {
  await row(page, name).getByRole("button", { name: "Gerenciar" }).click();
  await page.getByRole("dialog").waitFor();
};

describe.skipIf(!ready)("connectors in the browser on PostgreSQL", () => {
  let root = "";
  let db: ProofInstallation;
  let admin: Pool;
  let browser: Browser;
  let server: ChildProcess | undefined;
  let service: FakeRemote;
  let data = "";
  let revocations = "";
  let port = 0;
  // Everything the server wrote, and everything it sent to any page.
  let output = "";
  let sent = "";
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
      // The operator names the one address inside the network agents may reach.
      TUCANO_CONNECTOR_INTERNAL_ORIGINS: service.origin,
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
    const child = spawn(process.execPath, [BUILT], {
      env: env(),
      stdio: ["ignore", "pipe", "pipe"],
    });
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

  const open = async (width: number): Promise<Page> => {
    const context = await browser.newContext({
      locale: "pt-BR",
      serviceWorkers: "block",
      viewport: { height: 860, width },
    });
    await context.route("**/*", async (route) => {
      const { origin } = new URL(route.request().url());
      const known = origin === url() || origin === service.origin;
      await (known ? route.continue() : route.abort());
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (e) => errors.push(e.message));
    // Every answer and event come down one stream: all of it is kept.
    await page.exposeFunction("heard", (text: string) => {
      sent += text;
    });
    await page.addInitScript(() => {
      const Stream = window.EventSource;
      window.EventSource = class extends Stream {
        constructor(address: string | URL) {
          super(address);
          this.addEventListener("message", (e: MessageEvent<string>) => {
            window.heard(e.data).catch(() => {});
          });
        }
      };
    });
    return page;
  };
  beforeAll(async () => {
    service = await fakeRemote({ auth: "oauth", tools: TOOLS });
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-mcp-ui-")), "proof");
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
    data = mkdtempSync(path.join(tmpdir(), "pg-mcp-ui-data-"));
    revocations = mkdtempSync(path.join(tmpdir(), "pg-mcp-ui-registry-"));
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
    await service?.close();
    if (root !== "" && existsSync(path.join(root, "proof.json"))) {
      await cleanProof(root);
    }
    if (revocations !== "") {
      discardRevocations(revocations);
    }
  }, 120_000);

  it("connects services, gives an agent access and shows a secret to no one", async () => {
    cli("owner", "Ana Ficticia");
    await start();
    const owner = await open(1280);
    const code =
      /\?code=(?<code>[\w-]+)/u.exec(cli("pair"))?.groups?.code ?? "";
    await owner.goto(`${url()}/?code=${code}`);
    await Promise.all([
      owner.waitForURL(`${url()}/`),
      owner.locator('form[action="./pair"] button').click(),
    ]);
    await skipFirstSetup(owner);
    await owner.locator(FIELD).waitFor();
    await makeAgent(owner, "Lia");

    // The network drops the first times the list is read, as Chromium does when
    // it changes. Enough of them bring the button, and the list still comes.
    let drops = 2;
    const rpc = /\/rpc\?/u;
    await owner.route(rpc, async (route) => {
      const asks = route.request().postData()?.includes('"connections"');
      if (asks === true && drops > 0) {
        drops -= 1;
        await route.abort("failed");
      } else {
        await route.continue();
      }
    });
    await openPeople(owner);
    const askAgain = card(owner).getByRole("button", {
      name: "Tentar de novo",
    });
    await askAgain.scrollIntoViewIfNeeded();
    await shot(owner, "again-1280");
    await card(owner).getByText("Nenhum serviço está conectado").waitFor();
    expect(drops).toBe(0);
    await owner.unroute(rpc);
    const connectService = card(owner).getByRole("button", {
      name: "Conectar serviço",
    });
    const dialog = owner.getByRole("dialog");

    // The catalog offers what a server reaches, and nothing that needs a
    // program on someone's computer.
    await connectService.focus();
    await owner.keyboard.press("Enter");
    await dialog.locator('[data-service="github"]').waitFor();
    await expect(
      dialog.locator('[data-service="figma"]').count()
    ).resolves.toBe(1);
    await expect(fits(owner)).resolves.toBeTruthy();
    await shot(owner, "catalog-1280");
    await dialog.locator('[data-service="figma"]').scrollIntoViewIfNeeded();
    await shot(owner, "catalog-design-1280");
    await dialog.locator('[data-service="slack"]').getByRole("button").click();
    await expect(dialog.locator("input[readonly]").inputValue()).resolves.toBe(
      `${url()}/connectors/callback`
    );
    await shot(owner, "own-app-1280");
    await dialog.getByRole("button", { name: "Voltar" }).click();
    // What the one click will do is said before it.
    await dialog.locator('[data-service="sentry"]').getByRole("button").click();
    await dialog.getByText("Você entra na página do serviço").waitFor();
    await shot(owner, "sentry-1280");
    await dialog.getByRole("button", { name: "Voltar" }).click();

    // An address inside the network the operator did not name is refused.
    await dialog
      .getByRole("button", { name: "Conectar pelo endereço" })
      .click();
    const address = dialog.getByLabel("Endereço do servidor MCP");
    await address.fill("https://169.254.169.254/mcp");
    await owner.keyboard.press("Enter");
    await dialog.getByRole("alert").waitFor();
    await shot(owner, "inside-refused-1280");

    // The service's own page signs in, in a tab of its own, and comes back.
    await address.fill(service.url);
    await dialog.getByLabel("Nome aqui").fill("Tarefas");
    await dialog.getByText("Você entra na página do serviço").waitFor();
    await shot(owner, "before-sign-in-1280");
    const [tab] = await Promise.all([
      owner.context().waitForEvent("page"),
      owner.keyboard.press("Enter"),
    ]);
    await tab.getByRole("heading", { name: "está conectado" }).waitFor();
    await shot(tab, "signed-in-1280");
    const back = tab.url();
    await dialog.waitFor({ state: "detached" });
    await row(owner, "Tarefas").getByText("Conectado").waitFor();
    // The same way back again tells whoever started how it ended, and connects
    // nothing more.
    const again = await tab.goto(back);
    expect(again?.status()).toBe(200);
    await tab.getByRole("heading", { name: "está conectado" }).waitFor();
    const repeated = await tab.context().request.get(back, {
      headers: { accept: "application/json" },
    });
    expect(repeated.status()).toBe(200);
    await expect(repeated.json()).resolves.toStrictEqual({ name: "Tarefas" });
    const { rows: connected } = await admin.query(
      "SELECT name FROM connectors"
    );
    expect(connected).toStrictEqual([{ name: "Tarefas" }]);
    // One the server doesn't know leads nowhere.
    const unknown = new URL(back);
    unknown.searchParams.set("state", "made-up");
    const refused = await tab.goto(unknown.href);
    expect(refused?.status()).toBe(400);
    await tab.getByRole("heading", { name: "não foi conectado" }).waitFor();
    // Said in the browser's language, whatever the server's is.
    const inEnglish = await tab.context().request.get(unknown.href, {
      headers: { "accept-language": "en-US" },
    });
    await expect(inEnglish.text()).resolves.toContain(
      "Start again from Connectors"
    );
    // The desktop app asks for the same in words of its own, without a page.
    const forApp = await tab.context().request.get(unknown.href, {
      headers: { accept: "application/json", "accept-language": "pt-BR" },
    });
    expect(forApp.status()).toBe(400);
    await expect(forApp.text()).resolves.toMatch(
      /^\{"error":".*Comece de novo em Conectores\."\}$/u
    );
    await tab.close();
    // Nor does any for a stranger.
    const stranger = await open(1280);
    const answer = await stranger.goto(back);
    expect(answer?.status()).toBe(401);
    // Whoever started in the desktop app is signed in there, not here.
    await expect(
      stranger.getByRole("link", { name: "Abrir no app" }).getAttribute("href")
    ).resolves.toBe(
      signInReturnLink(url(), new URL(back).searchParams) ?? "no link"
    );
    await stranger.close();

    // One by token: a wrong one is refused and kept nowhere.
    service.auth = { token: TOKEN };
    await connectService.click();
    await dialog
      .getByRole("button", { name: "Conectar pelo endereço" })
      .click();
    await address.fill(service.url);
    await dialog.getByLabel("Nome aqui").fill("Projetos");
    await dialog.locator("select").selectOption("token");
    const token = dialog.getByLabel("Token", { exact: true });
    await expect(token.getAttribute("type")).resolves.toBe("password");
    await token.fill("fixture-wrong-token-FF66");
    await owner.keyboard.press("Enter");
    await dialog.getByRole("alert").waitFor();
    await token.fill(TOKEN);
    await owner.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await row(owner, "Projetos").getByText("Conectado").waitFor();

    // What each agent may do, which starts at nothing.
    await manage(owner, "Projetos");
    const level = dialog.getByLabel("Lia");
    await expect(level.inputValue()).resolves.toBe("none");
    await level.selectOption("read");
    await row(owner, "Projetos").getByText("1 agente").waitFor();
    await dialog.locator("summary").click();
    await dialog.getByText("search_issues").waitFor();
    await dialog.getByRole("button", { name: "Conferir" }).click();
    await owner.locator(".toast--ok").waitFor();
    await owner.locator(".toast--ok").waitFor({ state: "detached" });
    for (const width of [1280, 390]) {
      await owner.setViewportSize({ height: 860, width });
      await expect(fits(owner)).resolves.toBeTruthy();
      await shot(owner, `connector-${width}`);
    }
    await owner.setViewportSize({ height: 860, width: 1280 });
    await dialog.getByLabel("Nome aqui").fill("Projetos da equipe");
    await owner.keyboard.press("Enter");
    await dialog.getByText("Projetos da equipe", { exact: true }).waitFor();
    await owner.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });

    // The first sign-in stopped working: the check says so, and so does the
    // list, with the way to fix it.
    await manage(owner, "Tarefas");
    await dialog.getByRole("button", { name: "Conferir" }).click();
    await owner.locator('[data-state="signin"]').waitFor();
    await owner.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    for (const width of [1280, 390]) {
      await owner.setViewportSize({ height: 860, width });
      await card(owner).scrollIntoViewIfNeeded();
      await expect(fits(owner)).resolves.toBeTruthy();
      await shot(owner, `connectors-${width}`);
    }
    await owner.setViewportSize({ height: 860, width: 1280 });
    service.auth = "oauth";
    await manage(owner, "Tarefas");
    await dialog.getByRole("button", { name: "Conectar de novo" }).click();
    // A browser that opens no tab by itself leaves the link to the page.
    await owner.evaluate(() => {
      window.open = () => null;
    });
    await dialog.getByRole("button", { name: "Conectar" }).click();
    const page = dialog.getByRole("link");
    await page.waitFor();
    await expect(
      page.evaluate((el) => el === document.activeElement)
    ).resolves.toBeTruthy();
    await shot(owner, "sign-in-1280");
    // Another connector changing leaves this sign-in's window open.
    const second = await owner.context().newPage();
    await second.goto(url());
    await openPeople(second);
    await manage(second, "Projetos da equipe");
    const elsewhere = second.getByRole("dialog").getByLabel("Lia");
    await elsewhere.selectOption("none");
    await row(owner, "Projetos da equipe").getByText("Nenhum agente").waitFor();
    await expect(page.isVisible()).resolves.toBeTruthy();
    await elsewhere.selectOption("read");
    await row(owner, "Projetos da equipe").getByText("1 agente").waitFor();
    await expect(page.isVisible()).resolves.toBeTruthy();
    await second.close();
    // Signed in at the service on a browser this server doesn't know, and
    // finished by whoever started, as the desktop app does.
    const outside = await open(1280);
    await outside.goto((await page.getAttribute("href")) ?? "");
    await outside.getByRole("heading", { name: "Falta um passo" }).waitFor();
    const finished = await owner.context().request.get(outside.url(), {
      headers: { accept: "application/json" },
    });
    expect(finished.status()).toBe(200);
    await expect(finished.text()).resolves.toBe('{"name":"Tarefas"}');
    await outside.close();
    await dialog.waitFor({ state: "detached" });
    await expect(owner.locator('[data-state="signin"]').count()).resolves.toBe(
      0
    );

    // One connected with no sign-in whose service now asks for one: there is
    // no sign-in to do again, so its page says what to do instead.
    service.auth = "none";
    await connectService.click();
    await dialog
      .getByRole("button", { name: "Conectar pelo endereço" })
      .click();
    await address.fill(service.url);
    await dialog.getByLabel("Nome aqui").fill("Aberto");
    await dialog.locator("select").selectOption("none");
    await owner.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    service.auth = { token: TOKEN };
    await manage(owner, "Aberto");
    await dialog.getByRole("button", { name: "Conferir" }).click();
    await dialog.getByText("Remova o conector e conecte").waitFor();
    await row(owner, "Aberto").getByText("Remova o conector").waitFor();
    await dialog.getByRole("button", { name: "Remover" }).click();
    await owner
      .getByRole("dialog")
      .last()
      .getByRole("button", { name: "Remover" })
      .click();
    await row(owner, "Aberto").waitFor({ state: "detached" });
    service.auth = "oauth";

    // Where agents may reach: with only another domain in the list, the service
    // is stopped and says so. With the list off, it is as it was.
    const reaching = owner.locator("form.destinations");
    const reach = reaching.getByLabel("Os agentes podem chegar a");
    const domains = reaching.getByLabel("Domínios, um por linha");
    const keep = reaching.getByRole("button", { name: "Salvar destinos" });
    await expect(reach.inputValue()).resolves.toBe("any");
    await reach.selectOption("listed");
    await domains.fill("example.com\n*.com");
    await reaching.getByRole("alert").waitFor();
    await expect(keep.isDisabled()).resolves.toBeTruthy();
    await domains.fill("example.com\n*.example.com");
    await keep.click();
    await row(owner, "Projetos da equipe").getByText("Bloqueado").waitFor();
    for (const width of [1280, 390]) {
      await owner.setViewportSize({ height: 860, width });
      await reaching.scrollIntoViewIfNeeded();
      await expect(fits(owner)).resolves.toBeTruthy();
      await shot(owner, `destinations-${width}`);
      await card(owner).scrollIntoViewIfNeeded();
      await shot(owner, `destinations-blocked-${width}`);
    }
    await owner.setViewportSize({ height: 860, width: 1280 });
    await reach.selectOption("any");
    await keep.click();
    await row(owner, "Projetos da equipe").getByText("Conectado").waitFor();

    // A member sees no connector, and an administrator loses them with the
    // role, along with the token being typed.
    const people = new PostgresPeople(admin);
    const team = await people.people();
    const person = team.find((p) => p.role === "owner");
    if (person === undefined) {
      throw new Error("The owner is missing");
    }
    const invite = await people.createInvite(person, { role: "member" });
    const member = await open(390);
    await member.goto(`${url()}/?invite=${invite.code}`);
    await member.locator("#name").fill("Bruno Ficticio");
    await Promise.all([
      member.waitForURL(`${url()}/`),
      member.locator('form[action="./join"] button').click(),
    ]);
    await member.locator(".mobile-nav").click();
    await openPeople(member);
    await expect(card(member).count()).resolves.toBe(0);
    const role = owner.getByLabel("Papel de Bruno Ficticio");
    await role.selectOption("admin");
    await card(member)
      .getByRole("button", { name: "Conectar serviço" })
      .click();
    await expect(fits(member)).resolves.toBeTruthy();
    await shot(member, "catalog-390");
    await member
      .getByRole("button", { name: "Conectar pelo endereço" })
      .click();
    await expect(fits(member)).resolves.toBeTruthy();
    await shot(member, "by-address-390");
    await role.selectOption("member");
    await member.getByRole("dialog").waitFor({ state: "detached" });
    await expect(card(member).count()).resolves.toBe(0);

    // Still there after a restart; removed, it takes the access with it. Both
    // pages start over by themselves, each at its own moment, and that would
    // break a `reload` of the test at that moment.
    const startedOver = Promise.all([
      owner.waitForEvent("domcontentloaded"),
      member.waitForEvent("domcontentloaded"),
    ]);
    await stop();
    await start();
    await startedOver;
    await owner.reload();
    await openPeople(owner);
    await manage(owner, "Projetos da equipe");
    await expect(level.inputValue()).resolves.toBe("read");
    await owner.keyboard.press("Escape");
    for (const [language, name, title] of [
      ["en", "English", "Connectors"],
      ["tr", "Türkçe", "Bağlayıcılar"],
    ] as const) {
      await owner
        .getByRole("radiogroup", { name: "Idioma · Language" })
        .getByRole("radio", { exact: true, name })
        .click();
      await owner.getByRole("heading", { exact: true, name: title }).waitFor();
      const list = owner.locator("[data-connection]").last();
      await list.scrollIntoViewIfNeeded();
      await shot(owner, `connectors-${language}-1280`);
      await list.getByRole("button").click();
      await expect(fits(owner)).resolves.toBeTruthy();
      await shot(owner, `connector-${language}-1280`);
      await owner.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
    }
    await owner
      .getByRole("radiogroup", { name: "Idioma · Language" })
      .getByRole("radio", { exact: true, name: "Português" })
      .click();
    await manage(owner, "Projetos da equipe");
    await dialog.getByRole("button", { name: "Remover" }).click();
    await owner
      .getByRole("dialog")
      .last()
      .getByRole("button", { name: "Remover" })
      .click();
    await row(owner, "Projetos da equipe").waitFor({ state: "detached" });
    const { rows } = await admin.query("SELECT 1 FROM connector_access");
    expect(rows).toStrictEqual([]);

    const pages = (await owner.content()) + (await member.content());
    const secrets = [
      TOKEN,
      ...service.asked.flatMap((a) => a.authorization ?? []),
      ...service.oauth.live,
      ...service.oauth.refresh,
    ].map((s) => s.replace("Bearer ", ""));
    expect(secrets.length).toBeGreaterThan(3);
    for (const secret of secrets) {
      expect(sent).not.toContain(secret);
      expect(output).not.toContain(secret);
      expect(pages).not.toContain(secret);
    }
    expect(sent).toContain('"type":"connections"');
    expect(errors).toStrictEqual([]);
  }, 180_000);
});
