// The agents' computer in the app's real page on the built server (out/), on
// PostgreSQL, in Chromium: the owner connects one, its link comes in with the
// lines the page showed, a test runs, an agent is let in, and it is removed.
// The link is the real one, and its boxes only objects (helpers/fake-box.ts).
// Needs `npm run build`, Chromium (Playwright) and Docker: runs only with
// POSTGRES_PROOF=1. COMPUTERS_SHOTS=<folder> keeps pictures of what it saw.
import { existsSync } from "node:fs";
import path from "node:path";

import { chromium } from "playwright";
import type { Browser, Locator, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { serve } from "../src/runner/serve.ts";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { FakeBox } from "./helpers/fake-box";
import { withoutFirstSetup } from "./helpers/first-setup";
import { makeAgent } from "./helpers/make-agent";

const LATE = 120_000;
const SHOTS = process.env.COMPUTERS_SHOTS ?? "";
const FIELD = ".composer__field textarea";
const ready = builtServerReady && existsSync(chromium.executablePath());

let server: BuiltServer;
let browser: Browser;
const stop = new AbortController();
let link: Promise<void> | undefined;
const problems: string[] = [];
const say = (): void => {};

async function shoot(page: Page, name: string, at?: Locator): Promise<void> {
  for (const width of [1280, 390]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one width, then the other
    await page.setViewportSize({ height: 860, width });
    // oxlint-disable-next-line eslint/no-await-in-loop -- one width, then the other
    await at?.scrollIntoViewIfNeeded();
    // oxlint-disable-next-line eslint/no-await-in-loop -- one width, then the other
    const fits = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1
    );
    expect({ fits, name, width }).toStrictEqual({ fits: true, name, width });
    if (SHOTS !== "") {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one width, then the other
      await page.screenshot({
        animations: "disabled",
        path: path.join(SHOTS, `computers-${name}-${width}.png`),
      });
    }
  }
  await page.setViewportSize({ height: 860, width: 1280 });
}

describe.skipIf(!ready)("the agents' computer, in the browser", () => {
  beforeAll(async () => {
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start({});
    await withoutFirstSetup(server.admin);
    browser = await chromium.launch({ headless: true });
  }, 300_000);

  afterAll(async () => {
    stop.abort();
    await link;
    await browser?.close();
    await server?.clean();
  }, LATE);

  it(
    "is connected with what the page shows, tested, given to an agent and removed",
    async () => {
      const context = await browser.newContext({
        colorScheme: "light",
        locale: "pt-BR",
        serviceWorkers: "block",
        viewport: { height: 860, width: 1280 },
      });
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      page.on("pageerror", (error) => {
        problems.push(error.message);
      });
      await page.goto(/^http\S+$/mu.exec(server.command("pair"))?.[0] ?? "");
      await page.locator("form button").first().click();
      await page.locator(FIELD).waitFor();
      await makeAgent(page, "Lia");

      await page.getByRole("button", { name: "Pessoas e papéis" }).click();
      const card = page.locator(".card").filter({
        has: page.getByRole("heading", { name: "Computador dos agentes" }),
      });
      await card.getByText("Nenhum computador está conectado").waitFor();
      await shoot(page, "none", card);

      await card.getByRole("button", { name: "Conectar computador" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByLabel("Nome aqui").fill("Servidor principal");
      await shoot(page, "name");
      await page.keyboard.press("Enter");
      const lines = await dialog.locator("textarea").inputValue();
      await shoot(page, "key");
      const { address = "", key = "" } =
        /^POPOS_SERVER_URL=(?<address>\S+)\nPOPOS_RUNNER_KEY=(?<key>\S+)$/u.exec(
          lines
        )?.groups ?? {};
      expect(new URL(address).origin).toBe(server.url);
      await dialog.getByRole("button", { name: "Concluir" }).click();

      const row = card.locator("[data-runner]");
      await row.getByText("Sem conexão").waitFor();
      await shoot(page, "away", row);
      const boxes = [new FakeBox("1"), new FakeBox("2")];
      for (const box of boxes) {
        box.writes = "42\n";
      }
      const { signal } = stop;
      link = serve({ boxes, key, say, signal, url: new URL(address) });
      // Nothing asked again: the server says it came.
      await row.getByText("2 ambientes prontos").waitFor();
      await row.getByRole("button", { name: "Testar" }).click();
      await page.getByText("Servidor principal executou o teste.").waitFor();
      const allow = card.getByRole("switch", { name: "Lia" });
      await allow.click();
      await expect
        .poll(async () => await allow.getAttribute("aria-checked"))
        .toBe("true");
      await shoot(page, "ready", allow);

      const log = page.locator(".card").filter({
        has: page.getByRole("heading", { name: "Atividade" }),
      });
      await log.getByLabel("Tipo").selectOption("computer");
      await log.getByText("deixou Lia usar o computador").waitFor();
      await log.getByText("conectou o computador Servidor principal").waitFor();

      await row.getByRole("button", { name: "Remover" }).click();
      await dialog.getByRole("button", { name: "Remover" }).click();
      await card.getByText("Nenhum computador está conectado").waitFor();
      const answer = await fetch(`${server.url}/runner/next`, {
        body: '{"boxes":[],"hold":[]}',
        headers: { authorization: `Bearer ${key}`, "x-popos-link": "x" },
        method: "POST",
      });
      expect(answer.status).toBe(401);
      expect(server.log()).not.toContain(key);
      expect(problems).toStrictEqual([]);
    },
    LATE
  );
});
