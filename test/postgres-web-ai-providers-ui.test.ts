// The AI providers in the app's real page on the built server (out/), on
// PostgreSQL, in Chromium: the owner connects two with the keyboard, an agent
// answers through the one picked for it, a key is refused, replaced, checked
// and removed, a member sees none of it, and the server restarts. The providers
// are answered inside the server process by test/helpers/fake-ai-providers.ts,
// which refuses anything leaving the machine: no provider is ever called.
// Needs `npm run build`, Chromium (Playwright) and Docker: runs only with
// POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one page, one width after the other */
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
const FAKE = path.join(REPO, "test", "helpers", "fake-ai-providers.ts");
const ready =
  PROOF &&
  (process.env.GITHUB_ACTIONS === "true" ||
    (existsSync(BUILT) && existsSync(chromium.executablePath())));
const FIELD = ".composer__field textarea";
// Where the pictures of the screens go, when asked; nothing is written
// otherwise.
const SHOTS = process.env.AI_UI_SHOTS ?? "";
// Fixtures: no provider ever gave these.
const FIRST = "fixture-anthropic-one-AA11";
const SECOND = "fixture-anthropic-two-BB22";
const GEMINI = "fixture-gemini-only-CC33";
const WRONG = "fixture-anthropic-bad-DD44";
const KEYS = [FIRST, SECOND, GEMINI, WRONG];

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
    () => document.documentElement.scrollWidth <= window.innerWidth + 1
  );
const providers = (page: Page): Locator =>
  page.locator(".card").filter({
    has: page.getByRole("heading", { exact: true, name: "Contas de IA" }),
  });
const openPeople = async (page: Page): Promise<void> => {
  await page.getByRole("button", { name: "Pessoas e papéis" }).click();
  await page.getByRole("heading", { name: "Seu acesso" }).waitFor();
};
// Types a key into the open dialog and sends it, all from the keyboard.
const typeKey = async (page: Page, key: string): Promise<void> => {
  await page.getByLabel("Chave de API").fill(key);
  await page.keyboard.press("Enter");
};
// "Adicionar conta", then a key, from the keyboard.
const openKey = async (page: Page): Promise<void> => {
  await page.getByRole("button", { name: "Adicionar conta" }).focus();
  await page.keyboard.press("Enter");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Chave de API" })
    .focus();
  await page.keyboard.press("Enter");
};
const connect = async (
  page: Page,
  provider: string,
  key: string
): Promise<void> => {
  await openKey(page);
  await page.getByRole("dialog").locator("select").selectOption(provider);
  await typeKey(page, key);
  await page.getByRole("dialog").waitFor({ state: "detached" });
};
const row = (page: Page, provider: string): Locator =>
  page.locator(`[data-provider="${provider}"]`);
const openAgent = async (page: Page): Promise<void> => {
  const lia = page.locator(".agent-row", { hasText: "Lia" });
  await lia.hover();
  await lia.locator(".agent-row__gear").click();
};
// The save goes away once the server has what was changed.
const saveAgent = async (page: Page): Promise<void> => {
  const save = page.locator(".agent-page__save");
  await save.getByRole("button", { name: "Salvar" }).click();
  await save.waitFor({ state: "detached" });
};
const pickModel = async (page: Page, value: string): Promise<void> => {
  await openAgent(page);
  await page.getByLabel("Modelo de IA").selectOption(value);
  await saveAgent(page);
  await openPeople(page);
};
const ask = async (page: Page, text: string): Promise<void> => {
  await page.locator(FIELD).fill(`@lia ${text}`);
  await page.locator(FIELD).press("Enter");
};

describe.skipIf(!ready)("AI providers in the browser on PostgreSQL", () => {
  let root = "";
  let db: ProofInstallation;
  let admin: Pool;
  let browser: Browser;
  let server: ChildProcess | undefined;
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

  const open = async (width: number): Promise<Page> => {
    const context = await browser.newContext({
      locale: "pt-BR",
      serviceWorkers: "block",
      viewport: { height: 860, width },
    });
    await context.route("**/*", async (route) => {
      const ours = new URL(route.request().url()).origin === url();
      await (ours ? route.continue() : route.abort());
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
    root = path.join(mkdtempSync(path.join(tmpdir(), "pg-ai-ui-")), "proof");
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
    data = mkdtempSync(path.join(tmpdir(), "pg-ai-ui-data-"));
    revocations = mkdtempSync(path.join(tmpdir(), "pg-ai-ui-registry-"));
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

  it("connects, picks, replaces and removes providers, and shows a key to no one", async () => {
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
    const channel = owner.url();

    // Nothing connected: the card says so, and a new agent has no model to pick.
    await makeAgent(owner, "Lia", {
      job: async (dialog) => {
        await dialog.getByText("Mais opções").click();
        await expect(dialog.getByLabel("Modelo de IA").count()).resolves.toBe(
          0
        );
      },
    });
    const profile = owner.locator(".agent-page");
    await openPeople(owner);
    const card = providers(owner);
    await card.getByText("Nenhuma conta de IA está conectada ainda").waitFor();

    // A key the provider refuses is not kept, and the dialog says why.
    await openKey(owner);
    const dialog = owner.getByRole("dialog");
    const key = dialog.getByLabel("Chave de API");
    await expect(
      key.evaluate((e) => e === document.activeElement)
    ).resolves.toBeTruthy();
    await expect(key.getAttribute("type")).resolves.toBe("password");
    await dialog.locator("select").selectOption("anthropic");
    await typeKey(owner, WRONG);
    await dialog.getByRole("alert").getByText("O provedor recusou").waitFor();
    await shot(owner, "ai-key-refused-1280");
    // A paste that is too long is said, never cut.
    await typeKey(owner, "k".repeat(600));
    await dialog.getByRole("alert").getByText("no máximo 512").waitFor();
    await expect(key.inputValue()).resolves.toHaveLength(600);
    await typeKey(owner, FIRST);
    await dialog.waitFor({ state: "detached" });
    const claude = row(owner, "anthropic");
    await claude.getByText("Chave terminada em AA11").waitFor();
    await expect(claude.textContent()).resolves.toContain("Conectado");
    // The first one connected answers for everyone from then on.
    const byDefault = card.getByLabel("Modelo padrão");
    await expect
      .poll(async () => await byDefault.inputValue())
      .toBe("anthropic claude-sonnet-5-6");

    await connect(owner, "gemini", GEMINI);
    await row(owner, "gemini").getByText("Chave terminada em CC33").waitFor();

    // A member talks to the agent and sees nothing of what answers it.
    const people = new PostgresPeople(admin);
    const team = await people.people();
    const person = team.find((p) => p.role === "owner");
    if (person === undefined) {
      throw new Error("The owner is missing");
    }
    const invite = await people.createInvite(person, { role: "member" });
    // What the owner is typing survives the news of who just came in.
    await claude.getByRole("button", { name: "Trocar chave" }).click();
    await key.fill("typed and not sent yet");
    const member = await open(390);
    await member.goto(`${url()}/?invite=${invite.code}`);
    await member.locator("#name").fill("Bruno Ficticio");
    await Promise.all([
      member.waitForURL(`${url()}/`),
      member.locator('form[action="./join"] button').click(),
    ]);
    await owner
      .locator('[data-person="Bruno Ficticio"]')
      .waitFor({ state: "attached" });
    await expect(key.inputValue()).resolves.toBe("typed and not sent yet");
    await expect(
      key.evaluate((e) => e === document.activeElement)
    ).resolves.toBeTruthy();
    await owner.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await ask(member, "primeira pergunta");
    await member.getByText("Claude (claude-sonnet-5-6) leu:").waitFor();
    await member.locator(".mobile-nav").click();
    await member.getByRole("button", { name: "Pessoas e papéis" }).click();
    await member.getByRole("heading", { name: "Seu acesso" }).waitFor();
    await expect(providers(member).count()).resolves.toBe(0);
    await expect(member.content()).resolves.not.toContain("AA11");

    // The agent gets a model of its own: its next answer comes from there.
    await pickModel(owner, "gemini gemini-3.8-flash");
    await row(owner, "gemini").getByText("1 agente escolheu").waitFor();
    await member.goto(channel);
    await member.reload();
    await member.locator(FIELD).waitFor();
    await ask(member, "segunda pergunta");
    await member.getByText("Gemini (gemini-3.8-flash) leu:").waitFor();

    // And how much it thinks, right under the model.
    await openAgent(owner);
    const effort = profile.getByLabel("Esforço de raciocínio");
    await expect(effort.inputValue()).resolves.toBe("low");
    await effort.selectOption({ label: "Alto" });
    await saveAgent(owner);
    await owner.reload();
    await expect(effort.inputValue()).resolves.toBe("high");
    for (const width of [1280, 390]) {
      await owner.setViewportSize({ height: 860, width });
      await effort.scrollIntoViewIfNeeded();
      await expect(fits(owner)).resolves.toBeTruthy();
      await shot(owner, `ai-agent-effort-${width}`);
    }
    await owner.setViewportSize({ height: 860, width: 1280 });
    await openPeople(owner);

    // A key is replaced and checked where it is.
    await claude.getByRole("button", { name: "Trocar chave" }).click();
    await typeKey(owner, SECOND);
    await claude.getByText("Chave terminada em BB22").waitFor();
    await claude.getByRole("button", { name: "Conferir chave" }).click();
    // Good news doesn't look like a failure.
    const accepted = owner.locator(".toast--ok", {
      hasText: "Anthropic aceitou a chave.",
    });
    await accepted.waitFor();
    await expect(
      accepted.evaluate((e) => {
        const own = getComputedStyle(e).color;
        e.classList.remove("toast--ok");
        const failure = getComputedStyle(e).color;
        e.classList.add("toast--ok");
        return own === failure;
      })
    ).resolves.toBeFalsy();
    await shot(owner, "ai-key-accepted-1280");
    for (const width of [1280, 390]) {
      await owner.setViewportSize({ height: 860, width });
      await card.scrollIntoViewIfNeeded();
      await expect(fits(owner)).resolves.toBeTruthy();
      const past = await card.evaluate((element) =>
        [...element.querySelectorAll("*")].some(
          (e) => e.getBoundingClientRect().right > window.innerWidth + 1
        )
      );
      expect(past).toBeFalsy();
      await shot(owner, `ai-providers-${width}`);
    }
    await row(owner, "anthropic")
      .getByRole("button", { name: "Trocar chave" })
      .click();
    await owner.getByRole("dialog").waitFor();
    await expect(fits(owner)).resolves.toBeTruthy();
    await shot(owner, "ai-key-390");
    await owner.keyboard.press("Escape");
    await owner.setViewportSize({ height: 860, width: 1280 });

    // Removed: the agent stops and says so, and no other provider takes over.
    await row(owner, "gemini").getByRole("button", { name: "Remover" }).click();
    await owner
      .getByRole("dialog")
      .getByRole("button", { name: "Remover" })
      .click();
    await row(owner, "gemini").waitFor({ state: "detached" });
    await ask(member, "terceira pergunta");
    await member.getByText("o provedor de IA não está conectado").waitFor();
    // The agent's own note, in the language of the installation.
    await member.getByText("o provedor de IA que eu uso não está").waitFor();
    await expect(fits(member)).resolves.toBeTruthy();
    await shot(member, "ai-stopped-390");
    await openAgent(owner);
    await profile.getByText("O provedor deste agente não está").waitFor();
    await shot(owner, "ai-agent-gone-1280");

    // Back to the installation's default, also after the server restarts.
    await pickModel(owner, "");
    // Both pages start over by themselves, each at its own moment, and that
    // would break a `reload` of the test at that moment.
    const startedOver = Promise.all([
      owner.waitForEvent("domcontentloaded"),
      member.waitForEvent("domcontentloaded"),
    ]);
    await stop();
    await start();
    await startedOver;
    await member.reload();
    await member.locator(FIELD).waitFor();
    await ask(member, "quarta pergunta");
    await expect
      .poll(
        async () =>
          await member.getByText(/^Claude \(.*quarta pergunta/u).count()
      )
      .toBe(1);

    // An administrator sees the providers, and loses them, with the key being
    // typed, as soon as they are a member again.
    await owner.reload();
    await openPeople(owner);
    // With no default left, as when the server's own key goes away, the page
    // says who stops answering until one is picked.
    await admin.query("DELETE FROM ai_default");
    await owner.reload();
    await openPeople(owner);
    const missing = providers(owner).getByText("Nenhum modelo padrão foi");
    await missing.scrollIntoViewIfNeeded();
    await shot(owner, "ai-default-missing-1280");
    await providers(owner)
      .getByLabel("Modelo padrão")
      .selectOption("anthropic claude-sonnet-5-6");
    await missing.waitFor({ state: "detached" });
    const role = owner.getByLabel("Papel de Bruno Ficticio");
    await role.selectOption("admin");
    await member.locator(".mobile-nav").click();
    await member.getByRole("button", { name: "Pessoas e papéis" }).click();
    await row(member, "anthropic")
      .getByRole("button", { name: "Trocar chave" })
      .click();
    await member.getByLabel("Chave de API").fill("half a key");
    await role.selectOption("member");
    await member.getByRole("dialog").waitFor({ state: "detached" });
    await expect(providers(member).count()).resolves.toBe(0);

    const { rows } = await admin.query<{ provider: string; model: string }>(
      "select r.provider, r.model from reply_receipts r join agent_replies a on a.id = r.reply_id order by a.finished_at"
    );
    expect(rows).toStrictEqual([
      { model: "claude-sonnet-5-6", provider: "anthropic" },
      { model: "gemini-3.8-flash", provider: "gemini" },
      { model: "claude-sonnet-5-6", provider: "anthropic" },
    ]);
    const pages = (await owner.content()) + (await member.content());
    for (const secret of KEYS) {
      expect(sent).not.toContain(secret);
      expect(output).not.toContain(secret);
      expect(pages).not.toContain(secret);
    }
    // What the pages heard was really read: the last characters are there.
    expect(sent).toContain("AA11");
    expect(sent).toContain('"type":"ai"');
    expect(errors).toStrictEqual([]);
  }, 180_000);
});
