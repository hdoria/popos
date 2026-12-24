// The desktop app's own way in (docs/adr/0013) against the built server, with
// an SMTP server on 127.0.0.1: by email, with an invite's link, and again after
// its key was taken away. A data folder of its own and Chromium's mock keychain.
// Needs `npm run build`, a screen and Docker: runs only with POSTGRES_PROOF=1.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { _electron as electron } from "playwright";
import type { ElectronApplication, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { hashSecret } from "../src/core/people-rules";
import { inviteLink } from "../src/shared/servers";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { fakeSmtp } from "./helpers/fake-smtp";
import type { FakeSmtp } from "./helpers/fake-smtp";
import { withoutFirstSetup } from "./helpers/first-setup";
import { waitFor } from "./helpers/postgres-page";

const LATE = 120_000;
const ANA = "ana.prado@example.com";
const INVITE = "convite-de-teste-0123456789abcdef";
const REPO = path.join(import.meta.dirname, "..");
const ready =
  builtServerReady &&
  existsSync(path.join(REPO, "out/main/index.js")) &&
  (process.platform !== "linux" || process.env.DISPLAY !== undefined);

let server: BuiltServer;
let smtp: FakeSmtp;
let data = "";
let app: ElectronApplication | undefined;
let printed = "";
const keys = new Set<string>();

const keep = (text: Buffer): void => {
  printed += text.toString();
};

// Types in the server's own page and sends its form.
const typed = (id: string, text: string): string =>
  `document.querySelector('#${id}').value = '${text}'; document.querySelector('.go').click()`;

async function launch(): Promise<{ page: Page; running: ElectronApplication }> {
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  const running = await electron.launch({
    args: [".", "--use-mock-keychain", "--background"],
    cwd: REPO,
    env: { ...env, TUCANO_DATA: data, TUCANO_LOCALE: "pt-BR" },
  });
  app = running;
  running.process().stdout?.on("data", keep);
  running.process().stderr?.on("data", keep);
  const page = await running.firstWindow();
  page.setDefaultTimeout(15_000);
  await page.locator("#go").waitFor({ state: "attached" });
  return { page, running };
}

// The next question the app asks, answered with its nth button.
async function answerNext(running: ElectronApplication, button: number) {
  await running.evaluate(({ dialog }, response) => {
    dialog.showMessageBox = async (...args: unknown[]) => {
      Object.assign(globalThis, { asked: JSON.stringify(args.at(-1)) });
      return await Promise.resolve({ checkboxChecked: false, response });
    };
  }, button);
}

const askedLast = async (running: ElectronApplication): Promise<string> =>
  await running.evaluate(() => String(Reflect.get(globalThis, "asked")));

const openLink = async (
  running: ElectronApplication,
  link: string
): Promise<void> => {
  await running.evaluate(({ app: self }, url) => {
    self.emit("open-url", { preventDefault: () => true }, url);
  }, link);
};

// What the server's page inside the app's window answers.
async function inServer(
  running: ElectronApplication,
  script: string
): Promise<string> {
  return await running.evaluate(
    async ({ webContents }, { origin, js }) => {
      const view = webContents
        .getAllWebContents()
        .find((contents) => contents.getURL().startsWith(origin));
      const said: unknown = await view?.executeJavaScript(js);
      return String(said);
    },
    { js: script, origin: server.url }
  );
}

const SIGNED_IN =
  "String(!!document.querySelector('.composer__field textarea'))";
const seesTeam = async (running: ElectronApplication): Promise<void> => {
  await waitFor(
    "the team's page",
    async () => (await inServer(running, SIGNED_IN)) === "true"
  );
};

async function newestCode(had: number): Promise<string> {
  await waitFor("a code", () => smtp.mails.length > had);
  return smtp.mails.at(-1)?.code ?? "";
}

const saved = (): string =>
  readFileSync(path.join(data, "servers.json"), "utf-8");

async function keyInCookie(running: ElectronApplication): Promise<string> {
  const [{ id }] = z
    .tuple([z.object({ id: z.string() })])
    .parse(JSON.parse(saved()));
  const key = await running.evaluate(async ({ session }, server_) => {
    const jar = session.fromPartition(`persist:server-${server_}`).cookies;
    const [cookie] = await jar.get({ name: "tucano" });
    return cookie?.value ?? "";
  }, id);
  keys.add(key);
  return key;
}

describe.skipIf(!ready)("the desktop app's way in", () => {
  beforeAll(async () => {
    smtp = await fakeSmtp();
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start({
      TUCANO_SMTP_FROM: "popos@example.com",
      TUCANO_SMTP_HOST: "127.0.0.1",
      TUCANO_SMTP_PORT: String(smtp.port),
      TUCANO_SMTP_SECURITY: "none",
    });
    await withoutFirstSetup(server.admin);
    await server.admin.query(
      "INSERT INTO person_emails (person_id, email, confirmed_at) SELECT id, $1, 1 FROM people WHERE active",
      [ANA]
    );
    data = mkdtempSync(path.join(tmpdir(), "popos-desktop-email-"));
    writeFileSync(
      path.join(data, "desktop.json"),
      JSON.stringify({ server: server.url })
    );
  }, 300_000);

  afterAll(async () => {
    await app?.close();
    await server?.clean();
    await smtp?.close();
  }, LATE);

  it(
    "signs in with a code sent by email, and goes straight in the next time",
    async () => {
      const { page, running } = await launch();
      await page.locator("#email").fill(ANA);
      await expect(page.locator("#host").textContent()).resolves.toContain(
        new URL(server.url).host
      );
      const had = smtp.mails.length;
      await page.locator("#go").click();
      await page.locator("#code").fill(await newestCode(had));
      await page.locator("#go").click();
      await seesTeam(running);
      const key = await keyInCookie(running);
      expect(key).toMatch(/^p_/u);
      expect(saved()).not.toContain(key);
      const html = await page.content();
      expect(html).not.toContain(key);
      await running.close();

      const again = await launch();
      await seesTeam(again.running);
      await expect(keyInCookie(again.running)).resolves.toBe(key);
      await again.running.close();
    },
    LATE
  );

  it(
    "keeps the new key when the person signs in again inside the server's page",
    async () => {
      const { running } = await launch();
      await seesTeam(running);
      const old = await keyInCookie(running);
      await server.admin.query("DELETE FROM person_keys");
      await inServer(running, "location.reload()");
      await waitFor(
        "the way in",
        async () =>
          (await inServer(
            running,
            "String(!!document.querySelector('#email'))"
          )) === "true"
      );
      const had = smtp.mails.length;
      await inServer(running, typed("email", ANA));
      const code = await newestCode(had);
      await waitFor(
        "the code's field",
        async () =>
          (await inServer(
            running,
            "String(!!document.querySelector('#code'))"
          )) === "true"
      );
      await inServer(running, typed("code", code));
      await seesTeam(running);
      const key = await keyInCookie(running);
      expect(key).not.toBe(old);
      await running.close();
      const again = await launch();
      await seesTeam(again.running);
      await expect(keyInCookie(again.running)).resolves.toBe(key);
      await again.running.close();
    },
    LATE
  );

  it(
    "opens an invite's link only after asking, and spends it with the name",
    async () => {
      data = mkdtempSync(path.join(tmpdir(), "popos-desktop-invite-"));
      await server.admin.query(
        `INSERT INTO invites (hash, role, created_by, created_at, expires_at)
         SELECT $1, 'member', id, 0, 9999999999999 FROM people WHERE active LIMIT 1`,
        [hashSecret(INVITE)]
      );
      const { page, running } = await launch();
      // No address in this folder: the app asks for one.
      await page.locator("#address").waitFor();
      const link = inviteLink(server.url, INVITE) ?? "";
      await answerNext(running, 1);
      await openLink(running, link);
      await waitFor("the question", async () => {
        const asked = await askedLast(running);
        return asked.includes(new URL(server.url).host);
      });
      await expect(page.locator("#person").count()).resolves.toBe(0);

      await answerNext(running, 0);
      await openLink(running, link);
      await page.locator("#person").fill("Bia Lima");
      const { rows } = await server.admin.query<{ used_at: string | null }>(
        "SELECT used_at FROM invites"
      );
      expect(rows[0]?.used_at).toBeNull();
      await page.locator("#go").click();
      await seesTeam(running);
      await keyInCookie(running);
      const people = await server.admin.query<{ name: string }>(
        "SELECT name FROM people WHERE active ORDER BY name"
      );
      expect(people.rows.map(({ name }) => name)).toStrictEqual([
        "Ana Prado",
        "Bia Lima",
      ]);
      await running.close();
    },
    LATE
  );

  it("printed no key, code, address or invite", () => {
    expect(keys.size).toBe(3);
    const codes = smtp.mails.flatMap(({ code }) => code ?? []);
    for (const secret of [ANA, INVITE, ...keys, ...codes]) {
      expect(printed + server.log()).not.toContain(secret);
    }
  });
});
