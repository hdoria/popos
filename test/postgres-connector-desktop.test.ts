// Connecting a service from the desktop app, whose sign-in page opens in the
// system's browser: the browser is not signed in to the server, so it hands the
// way back to the app (src/shared/sign-in-return.ts). The built app against the
// built server and a service of the test's own. Needs `npm run build`, a
// screen, Chromium (Playwright) and Docker: runs only with POSTGRES_PROOF=1.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { chromium, _electron as electron } from "playwright";
import type { Browser, ElectronApplication } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { pairingLink } from "../src/shared/servers";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { fakeRemote } from "./helpers/fake-remote-mcp";
import type { FakeRemote } from "./helpers/fake-remote-mcp";
import { withoutFirstSetup } from "./helpers/first-setup";
import { waitFor } from "./helpers/postgres-page";

const REPO = path.join(import.meta.dirname, "..");
const SHOTS = process.env.CONNECTORS_UI_SHOTS ?? "";
const ready =
  builtServerReady &&
  existsSync(path.join(REPO, "out/main/index.js")) &&
  existsSync(chromium.executablePath()) &&
  (process.platform !== "linux" || process.env.DISPLAY !== undefined);

const button = (name: string): string =>
  `[...document.querySelectorAll('button, [role=dialog] a')].find((b) => (b.getAttribute('aria-label') ?? b.textContent).trim().startsWith('${name}'))`;

describe.skipIf(!ready)("a service connected from the desktop app", () => {
  let server: BuiltServer;
  let service: FakeRemote;
  let browser: Browser;
  let app: ElectronApplication;
  let printed = "";
  const keep = (text: Buffer): void => {
    printed += text.toString();
  };

  // What the server's page inside the app's window answers.
  const inServer = async (script: string): Promise<string> =>
    await app.evaluate(
      async ({ webContents }, { js, origin }) => {
        const view = webContents
          .getAllWebContents()
          .find((contents) => contents.getURL().startsWith(origin));
        const said: unknown = await view?.executeJavaScript(js);
        return String(said);
      },
      { js: script, origin: server.url }
    );
  const seen = async (what: string, script: string): Promise<void> => {
    await waitFor(
      what,
      async () => (await inServer(`String(!!(${script}))`)) === "true"
    );
  };
  const press = async (name: string): Promise<void> => {
    await seen(name, button(name));
    await inServer(`${button(name)}.click()`);
  };
  const type = async (nth: number, text: string): Promise<void> => {
    await inServer(
      `document.querySelectorAll('[role=dialog] input')[${nth}].focus()`
    );
    await app.evaluate(
      async ({ webContents }, { origin, typed }) => {
        const view = webContents
          .getAllWebContents()
          .find((contents) => contents.getURL().startsWith(origin));
        await view?.insertText(typed);
      },
      { origin: server.url, typed: text }
    );
  };
  const openLink = async (link: string): Promise<void> => {
    await app.evaluate(({ app: self }, url) => {
      self.emit("open-url", { preventDefault: () => true }, url);
    }, link);
  };
  const kept = async (name: string): Promise<string> =>
    await app.evaluate(
      (_electron, at) => String(Reflect.get(globalThis, at) ?? ""),
      name
    );

  beforeAll(async () => {
    service = await fakeRemote({
      auth: "oauth",
      tools: [{ annotations: { readOnlyHint: true }, name: "find_issues" }],
    });
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start({ TUCANO_CONNECTOR_INTERNAL_ORIGINS: service.origin });
    await withoutFirstSetup(server.admin);
    browser = await chromium.launch({ headless: true });
    const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
    app = await electron.launch({
      args: [".", "--use-mock-keychain", "--background"],
      cwd: REPO,
      env: {
        ...env,
        TUCANO_DATA: mkdtempSync(path.join(tmpdir(), "popos-desktop-return-")),
        TUCANO_LOCALE: "pt-BR",
      },
    });
    app.process().stdout?.on("data", keep);
    app.process().stderr?.on("data", keep);
    await app.firstWindow();
    // The questions it asks are answered yes, and the system's browser is this
    // test's own.
    await app.evaluate(({ dialog, shell }) => {
      dialog.showMessageBox = async (...args: unknown[]) => {
        const asks = Number(Reflect.get(globalThis, "asks") ?? 0) + 1;
        const asked = JSON.stringify(args.at(-1));
        Object.assign(globalThis, { asked, asks });
        return await Promise.resolve({ checkboxChecked: false, response: 0 });
      };
      shell.openExternal = async (url: string) => {
        await Promise.resolve();
        const opens = Number(Reflect.get(globalThis, "opens") ?? 0) + 1;
        Object.assign(globalThis, { opened: url, opens });
      };
      // What the server says each time to the app itself.
      const { fetch } = globalThis;
      globalThis.fetch = async (...args) => {
        const answer = await fetch(...args);
        Object.assign(globalThis, { answered: answer.status });
        return answer;
      };
    });
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await browser?.close();
    await server?.clean();
    await service?.close();
  }, 120_000);

  it("is finished in the app, by the button of a browser no one is signed in on", async () => {
    const code =
      /\?code=(?<code>[\w-]+)/u.exec(server.command("pair"))?.groups?.code ??
      "";
    await openLink(pairingLink({ code, origin: server.url }));
    await press("Pessoas e papéis");
    await press("Conectar serviço");
    await press("Conectar pelo endereço");
    await type(0, service.url);
    await type(1, "Tarefas");
    // One click: the page opens in the system's browser by itself.
    await inServer(
      "document.querySelector('[role=dialog] [type=submit]').click()"
    );
    await waitFor("the browser", async () => (await kept("opened")) !== "");

    const page = await browser.newPage({ locale: "pt-BR" });
    const back = await page.goto(await kept("opened"));
    expect(back?.status()).toBe(401);
    expect(page.url()).toContain(`${server.url}/connectors/callback?`);
    await expect(kept("opens")).resolves.toBe("1");
    await page.getByRole("heading", { name: "Falta um passo" }).waitFor();
    if (SHOTS !== "") {
      await page.screenshot({ path: path.join(SHOTS, "finish-in-app.png") });
    }
    const link =
      (await page
        .getByRole("link", { name: "Abrir no app" })
        .getAttribute("href")) ?? "";

    // Coming back to the browser connected nothing by itself.
    const { rows: before } = await server.admin.query(
      "SELECT id FROM connectors"
    );
    expect(before).toStrictEqual([]);

    await openLink(link);
    await seen(
      "the connector",
      "[...document.querySelectorAll('[data-connection][data-state=ready]')].find((r) => r.textContent.includes('Tarefas'))"
    );
    await seen(
      "no window left open",
      "!document.querySelector('[role=dialog]')"
    );

    // The only question so far was the pairing's.
    await expect(kept("asked")).resolves.toContain("Conectar ao");

    // The same link again ends as it did, and one the server doesn't know is
    // refused in words: the only ones since the pairing. Neither connects.
    await app.evaluate(() => {
      Object.assign(globalThis, { answered: "" });
    });
    await openLink(link);
    await waitFor(
      "the same answer",
      async () => (await kept("answered")) === "200"
    );
    const unknown = new URL(link);
    unknown.searchParams.set("state", "made-up");
    await openLink(unknown.href);
    await waitFor("the refusal", async () => {
      const asked = await kept("asked");
      return asked.includes("já foi usada");
    });
    await expect(kept("asks")).resolves.toBe("2");
    const { rows } = await server.admin.query("SELECT id FROM connectors");
    expect(rows).toHaveLength(1);
    const secret = new URL(link).searchParams.get("code") ?? "none";
    expect(printed + server.log()).not.toContain(secret);
  }, 120_000);
});
