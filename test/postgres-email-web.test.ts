// Signing in by email on the built server (docs/adr/0013), from outside: in
// Chromium, over HTTP as another site would and as the desktop app does, with an
// SMTP server on 127.0.0.1. The codes are read from the messages it was given.
// Needs `npm run build`, Chromium (Playwright) and Docker: runs only with
// POSTGRES_PROOF=1. EMAIL_SHOTS=<folder> keeps pictures of what it saw.
import { existsSync } from "node:fs";
import path from "node:path";

import { chromium } from "playwright";
import type { Browser, Page, Request } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { ServerDoor } from "../src/main/server-door";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { fakeSmtp } from "./helpers/fake-smtp";
import type { FakeMail, FakeSmtp } from "./helpers/fake-smtp";
import { withoutFirstSetup } from "./helpers/first-setup";
import { losingDoor } from "./helpers/lost-answer";
import { waitFor } from "./helpers/postgres-page";

const LATE = 120_000;
const SHOTS = process.env.EMAIL_SHOTS ?? "";
const APP = ".composer__field textarea";
const ANA = "ana.prado@example.com";
const ANA_NEW = "ana@pomar.example.com";
const ANA_NEXT = "prado@pomar.example.com";
const BIA = "bia@example.com";
const CAIO = "caio@example.com";
const DUDA = "duda@example.com";
const EVA = "eva@example.com";
const FABIO = "fabio@example.com";
const GIL = "gil@example.com";
const HELO = "helo@example.com";
const NOBODY = "nobody@example.com";
// Where people open the server, which here answers only on 127.0.0.1.
const SITE = "https://popos.example.com";
// What settings say of a code that the mail server didn't say it took.
const UNCONFIRMED = "Não conseguimos confirmar o envio do código";

let server: BuiltServer;
let smtp: FakeSmtp;
let browser: Browser;
// Every address the browser asked for, and what went wrong on its pages.
const visited: string[] = [];
const problems: string[] = [];

// The first thing the app asks for.
const opens = (request: Request): boolean =>
  new URL(request.url()).pathname === "/rpc" &&
  /"method":"snapshot"/u.test(request.postData() ?? "");

const settings = (): Record<string, string> => ({
  TUCANO_SMTP_FROM: "popos@example.com",
  TUCANO_SMTP_HOST: "127.0.0.1",
  TUCANO_SMTP_PASSWORD: "hush-hush",
  TUCANO_SMTP_PORT: String(smtp.port),
  TUCANO_SMTP_SECURITY: "none",
  TUCANO_SMTP_USER: "popos",
});

const mailsTo = (email: string): FakeMail[] =>
  smtp.mails.filter(({ to }) => to === email.toLowerCase());

// The code of the first message to `email` past the `had` it already got.
async function codeTo(email: string, had: number): Promise<string> {
  await waitFor(`a message to ${email}`, () => mailsTo(email).length > had);
  const code = mailsTo(email).at(-1)?.code;
  if (code === undefined) {
    throw new Error("The message carries no code");
  }
  return code;
}

async function newPage(width = 1280): Promise<Page> {
  const context = await browser.newContext({
    colorScheme: "light",
    locale: "pt-BR",
    serviceWorkers: "block",
    viewport: { height: 860, width },
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: server.url,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("request", (request) => {
    visited.push(request.url());
  });
  page.on("pageerror", (error) => {
    problems.push(error.message);
  });
  return page;
}

async function shoot(page: Page, name: string): Promise<void> {
  await page.evaluate(async () => {
    // Long ones only decorate, and never settle. One that is cancelled rejects,
    // and is over all the same.
    const moving = document
      .getAnimations()
      .filter((a) => Number(a.effect?.getComputedTiming().endTime) < 1000);
    await Promise.allSettled(
      moving.map(async ({ finished }) => await finished)
    );
  });
  const fits = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1
  );
  expect({ fits, name }).toStrictEqual({ fits: true, name });
  if (SHOTS !== "") {
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }
}

async function signIn(page: Page, email: string): Promise<void> {
  const had = mailsTo(email).length;
  await page.goto(server.url);
  await page.locator("#email").fill(email);
  await page.keyboard.press("Enter");
  await page.locator("#code").fill(await codeTo(email, had));
  await page.keyboard.press("Enter");
}

// Signs a page in as the owner with the link the operator's command prints.
async function ownerPage(): Promise<Page> {
  const link = /^http\S+$/mu.exec(server.command("pair"))?.[0] ?? "";
  const page = await newPage();
  await page.goto(link);
  await page.locator("form button").first().click();
  await page.locator(APP).waitFor();
  return page;
}

// How many browsers count apart from strangers when they ask for a code.
const knownBrowsers = async (): Promise<number> => {
  const { rowCount } = await server.admin.query("SELECT 1 FROM known_browsers");
  return rowCount ?? 0;
};

const openPeople = async (page: Page): Promise<void> => {
  await page.getByRole("button", { name: "Pessoas e papéis" }).click();
  await page.locator('[data-testid="my-email"]').waitFor();
};

async function confirmEmail(page: Page, email: string): Promise<void> {
  const row = page.locator('[data-testid="my-email"]');
  const had = mailsTo(email).length;
  await row.locator("input[type=email]").fill(email);
  await row.getByRole("button", { name: "Receber código" }).click();
  const code = await codeTo(email, had);
  await row.locator("input[autocomplete=one-time-code]").fill(code);
  await row.getByRole("button", { name: "Confirmar" }).click();
  await row.getByText(`Você entra com ${email}`).waitFor();
}

const post = async (
  fields: Record<string, string>,
  headers: Record<string, string>
): Promise<Response> =>
  await fetch(`${server.url}/sign-in`, {
    body: new URLSearchParams(fields),
    headers,
    method: "POST",
    redirect: "manual",
  });

// An invite from the owner, newer than the ones made with a smaller `at`.
async function inviteAt(
  at: number,
  email: string,
  role: "admin" | "member"
): Promise<void> {
  await server.admin.query(
    `INSERT INTO invites (hash, role, created_by, created_at, expires_at, email)
     SELECT $1, $2, id, $3, 9999999999999, $4 FROM people WHERE role = 'owner'`,
    [`${email}-${at}`, role, at, email]
  );
}

// The roles of whoever is here by this name.
async function rolesOf(name: string): Promise<string[]> {
  const { rows } = await server.admin.query<{ role: string }>(
    "SELECT role FROM people WHERE name = $1",
    [name]
  );
  return rows.map(({ role }) => role);
}

// The devices of whoever has this address.
async function devicesOf(email: string): Promise<number> {
  const { rowCount } = await server.admin.query(
    "SELECT 1 FROM person_keys JOIN person_emails USING (person_id) WHERE email = $1",
    [email]
  );
  return rowCount ?? 0;
}

// The cookie an answer sets, as the next request sends it. Empty: none.
const cookieOf = (answer: Response, name: string): string =>
  answer.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith(`${name}=`))
    ?.split(";", 1)[0] ?? "";

const app = (): ServerDoor =>
  new ServerDoor(server.url, { name: "Mac da Ana", platform: "darwin" });

async function appCode(email: string): Promise<{ code: string; flow: string }> {
  const had = mailsTo(email).length;
  const asked = await app().ask(email, "pt");
  if (asked.status !== "sent" || asked.flow === undefined) {
    throw new Error(`Asked for a code: ${asked.status}`);
  }
  return { code: await codeTo(email, had), flow: asked.flow };
}

// Everything the server says about one address, but what is new each time.
async function answersTo(email: string): Promise<string> {
  const origin = server.url;
  const form = await post({ do: "email", email, lang: "pt" }, { origin });
  const cookie = cookieOf(form, "popos-signin");
  const page = await fetch(origin, {
    headers: { accept: "text/html", cookie },
  });
  const wrong = await post({ code: "12345", do: "code" }, { cookie, origin });
  const asked = await app().ask(email, "pt");
  return JSON.stringify([
    form.status,
    form.headers.get("location"),
    cookie.length,
    await page.text(),
    wrong.status,
    await wrong.text(),
    { ...asked, flow: "", resendIn: 0 },
  ])
    .replaceAll(email, "it")
    .replaceAll(/--wait:\d+s/gu, "");
}

const ready = builtServerReady && existsSync(chromium.executablePath());

describe.skipIf(!ready)("signing in by email on the built server", () => {
  beforeAll(async () => {
    smtp = await fakeSmtp();
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start(settings());
    await withoutFirstSetup(server.admin);
    browser = await chromium.launch({ headless: true });
  }, 300_000);

  // Also when a case fails while it refuses: the ones after it need their codes.
  afterEach(() => {
    smtp.hangUp(false);
    smtp.refuse(undefined);
  });

  afterAll(async () => {
    await browser?.close();
    await server?.clean();
    await smtp?.close();
  }, LATE);

  it(
    "refuses whoever isn't signed in, and gives a browser the way in",
    async () => {
      const program = await fetch(server.url);
      expect(program.status).toBe(401);
      await expect(program.text()).resolves.not.toContain("<");
      const page = await fetch(server.url, {
        headers: { accept: "text/html" },
      });
      expect(page.status).toBe(401);
      expect(page.headers.get("cache-control")).toBe("no-store, no-transform");
      expect(page.headers.get("content-security-policy")).toMatch(
        /default-src 'none'/u
      );
      await expect(page.text()).resolves.toContain('name="email"');
      const rpc = await fetch(`${server.url}/rpc`, {
        headers: { accept: "text/html", origin: server.url },
        method: "POST",
      });
      expect(rpc.status).toBe(401);
    },
    LATE
  );

  it(
    "lets a person put their address on their account and come in with it on a phone",
    async () => {
      const desk = await ownerPage();
      await openPeople(desk);
      const row = desk.locator('[data-testid="my-email"]');
      await shoot(desk, "settings-no-email");
      await row.locator("input[type=email]").fill("ana.prado@");
      await row.getByRole("button", { name: "Receber código" }).click();
      expect(mailsTo(ANA)).toHaveLength(0);
      await row.locator("input[type=email]").fill(ANA);
      await row.getByRole("button", { name: "Receber código" }).click();
      const code = await codeTo(ANA, 0);
      const field = row.locator("input[autocomplete=one-time-code]");
      await field.fill(code === "000000" ? "000001" : "000000");
      await row.getByRole("button", { name: "Confirmar" }).click();
      await row.getByRole("alert").getByText("Restam 4 tentativas").waitFor();
      await shoot(desk, "settings-wrong-code");
      await field.fill(code);
      await row.getByRole("button", { name: "Confirmar" }).click();
      await row.getByText(`Você entra com ${ANA}`).waitFor();
      await shoot(desk, "settings-confirmed");

      const phone = await newPage(390);
      await signIn(phone, "Ana.Prado@Example.COM");
      await phone.waitForURL(`${server.url}/`);
      await phone.locator(APP).waitFor();
      const cookies = await phone.context().cookies();
      const key = cookies.find(({ name }) => name === "tucano");
      expect(key).toMatchObject({ httpOnly: true });
      expect(cookies.map(({ name }) => name).toSorted()).toStrictEqual([
        "popos-known",
        "tucano",
      ]);
      // It is one more of their devices, and leaves like any other.
      const phones = desk
        .locator(".table__row")
        .filter({ hasText: "Chrome" })
        .filter({ hasNotText: "este" });
      await desk.reload();
      await openPeople(desk);
      await phones.getByRole("button", { name: "Desconectar" }).click();
      await phones.waitFor({ state: "detached" });
      await expect(knownBrowsers()).resolves.toBe(0);
      await phone.reload();
      await phone.locator("#email").waitFor();
      await shoot(phone, "phone-disconnected");
      await desk.context().close();
    },
    LATE
  );

  it(
    "tells the person's other pages and the old address when the address changes",
    async () => {
      const [here, there] = [await newPage(), await newPage(390)];
      for (const page of [here, there]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each reads its own message
        await signIn(page, ANA);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
        await page.locator(APP).waitFor();
      }
      // Signed in before, and closed since a version that never looked at this.
      const older = await newPage(390);
      await signIn(older, ANA);
      await older.locator(APP).waitFor();
      await older.evaluate(() => {
        localStorage.clear();
      });
      await older.goto("about:blank");
      await openPeople(here);
      const row = here.locator('[data-testid="my-email"]');
      await row.getByRole("button", { name: "Trocar" }).click();
      const had = mailsTo(ANA).length;
      await confirmEmail(here, ANA_NEW);
      const notice = there.getByRole("alert").getByText(ANA_NEW);
      await notice.waitFor();
      await shoot(there, "phone-notice");
      await expect(here.locator(".email-banner").count()).resolves.toBe(0);
      await waitFor(
        "a word to the old address",
        () => mailsTo(ANA).length > had
      );
      const told = mailsTo(ANA).at(-1);
      expect(told?.code).toBeUndefined();
      expect(told?.text).not.toContain(ANA_NEW);
      // It is there after a reload too, until the person answers it.
      await there.reload();
      await there.getByRole("button", { name: "Fui eu" }).click();
      await notice.waitFor({ state: "detached" });
      await there.reload();
      await there.locator(APP).waitFor();
      await expect(there.locator(".email-banner").count()).resolves.toBe(0);
      await older.goto(server.url);
      await older.getByRole("alert").getByText(ANA_NEW).waitFor();
      // The one that made the change, and one that came in after it, hear nothing.
      await here.reload();
      const newer = await newPage();
      await signIn(newer, ANA_NEW);
      await newer.locator(APP).waitFor();
      for (const page of [here, newer]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
        await openPeople(page);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
        await expect(page.locator(".email-banner").count()).resolves.toBe(0);
      }
      await Promise.all(
        [here, there, older, newer].map(async (page) => {
          await page.context().close();
        })
      );
    },
    LATE
  );

  it(
    "says in settings that the code could not go, and nothing at the door",
    async () => {
      const desk = await newPage();
      await signIn(desk, ANA_NEW);
      await openPeople(desk);
      const row = desk.locator('[data-testid="my-email"]');
      await row.getByRole("button", { name: "Trocar" }).click();
      smtp.refuse("535 5.7.8 Username and Password not accepted");
      await row.locator("input[type=email]").fill(ANA_NEXT);
      await row.getByRole("button", { name: "Receber código" }).click();
      const alert = row.getByRole("alert");
      await alert.getByText(UNCONFIRMED).waitFor();
      await expect(row.textContent()).resolves.not.toMatch(
        /535|5\.7\.8|Username|smtp/iu
      );
      await shoot(desk, "settings-not-sent");
      const door = await newPage(390);
      const asked = mailsTo(ANA_NEW).length;
      await door.goto(server.url);
      await door.locator("#email").fill(ANA_NEW);
      await door.keyboard.press("Enter");
      await door.locator("#code").waitFor();
      await expect(door.getByRole("alert").count()).resolves.toBe(0);
      // Nor when it is read again once its own message was refused, which waits
      // for less than one on its way does.
      await waitFor("the door's message refused", async () => {
        const { rowCount } = await server.admin.query(
          "SELECT 1 FROM email_outbox WHERE email = $1 AND attempts > 0 AND next_at < created_at + 30000",
          [ANA_NEW]
        );
        return rowCount === 1;
      });
      await door.reload();
      await door.locator("#code").waitFor();
      await expect(door.getByRole("alert").count()).resolves.toBe(0);
      await expect(door.locator("body").textContent()).resolves.not.toContain(
        UNCONFIRMED
      );
      await door.context().close();
      // The server took it on the next try: the page says so by itself.
      smtp.refuse(undefined);
      const code = await codeTo(ANA_NEXT, 0);
      await alert.waitFor({ state: "detached" });
      expect(code).toMatch(/^\d{6}$/u);
      // The door's goes again too: left waiting, it would come in place of the
      // code the next sign-in asks for.
      await codeTo(ANA_NEW, asked);
      // Signing itself out, it still counts apart when it comes back.
      const had = await knownBrowsers();
      const current = desk.locator(".table__row").filter({ hasText: "(este)" });
      await current.getByRole("button", { name: "Desconectar" }).click();
      await desk
        .locator(".modal")
        .getByRole("button", { name: "Desconectar" })
        .click();
      await desk.getByText("Este aparelho foi desconectado").waitFor();
      await expect(knownBrowsers()).resolves.toBe(had);
      await desk.context().close();
    },
    LATE
  );

  it(
    "doesn't say that the code didn't go when only the mail server's answer was lost",
    async () => {
      const desk = await ownerPage();
      await openPeople(desk);
      const row = desk.locator('[data-testid="my-email"]');
      await row.getByRole("button", { name: "Trocar" }).click();
      const had = mailsTo(ANA_NEW).length;
      smtp.hangUp(true);
      // The address she has already: confirmed again, nothing changes.
      await row.locator("input[type=email]").fill(ANA_NEW);
      await row.getByRole("button", { name: "Receber código" }).click();
      const alert = row.getByRole("alert");
      await alert.getByText(UNCONFIRMED).waitFor();
      await expect(alert.textContent()).resolves.toContain(
        "Se ele chegar em até 10 minutos, pode usar."
      );
      await expect(row.textContent()).resolves.not.toContain("que enviamos");
      await shoot(desk, "settings-not-confirmed");
      // It had gone, and what the notice says of it holds.
      const code = await codeTo(ANA_NEW, had);
      await row.locator("input[autocomplete=one-time-code]").fill(code);
      await row.getByRole("button", { name: "Confirmar" }).click();
      await row.getByText(`Você entra com ${ANA_NEW}`).waitFor();
      await alert.waitFor({ state: "detached" });
      await desk.context().close();
    },
    LATE
  );

  it(
    "brings in who was invited, from the invite's address and from its link",
    async () => {
      const desk = await newPage();
      await signIn(desk, ANA_NEW);
      await openPeople(desk);
      await desk.getByRole("button", { name: "Convidar" }).click();
      const form = desk.locator(".modal");
      await form.getByLabel("Nome").fill("Bia");
      await form.locator("input[type=email]").fill(BIA);
      await form.locator("select").selectOption("all");
      await shoot(desk, "invite-with-email");
      await form.getByRole("button", { name: "Criar convite" }).click();
      await desk.locator(".invite-ready").waitFor();
      await desk.getByRole("button", { name: "Pronto" }).click();

      const theirs = await newPage(390);
      await signIn(theirs, BIA);
      await theirs.locator("#name").waitFor();
      await expect(theirs.locator("#name").inputValue()).resolves.toBe("Bia");
      await shoot(theirs, "phone-join");
      await theirs.locator("#name").fill("Bia Lima");
      await theirs.keyboard.press("Enter");
      await theirs.locator(APP).waitFor();
      await desk.getByText("Bia Lima").first().waitFor();

      await desk.getByRole("button", { name: "Convidar" }).first().click();
      await form.locator("select").selectOption("all");
      await form.getByRole("button", { name: "Criar convite" }).click();
      await desk.locator(".invite-ready").waitFor();
      await desk.getByRole("button", { name: "copiar só o link" }).click();
      const invite = await desk.evaluate(
        async () => await navigator.clipboard.readText()
      );
      const guest = await newPage();
      await guest.goto(invite);
      const toApp = guest.getByRole("link", { name: "Abrir no app" });
      const link = new URL((await toApp.getAttribute("href")) ?? "");
      expect(link.protocol).toBe("popos:");
      expect(link.searchParams.get("url")).toBe(server.url);
      expect(invite).toContain(link.searchParams.get("invite"));
      await shoot(guest, "invite-page");
      // The browser still works, and the link asks nobody to prove an address.
      await guest.locator("#name").fill("Caio Reis");
      await guest.keyboard.press("Enter");
      await guest.locator(APP).waitFor();
      // The next tests stop the server. A page left open would lose a request, or
      // load again halfway through, and its error would count as a problem.
      await Promise.all(
        [desk, theirs, guest].map(async (page) => {
          await page.context().close();
        })
      );
    },
    LATE
  );

  it(
    "starts a page over when the network loses the first thing it asks for",
    async () => {
      const desk = await ownerPage();
      let asked = 0;
      await desk.route("**/rpc?*", async (route) => {
        if (opens(route.request())) {
          asked += 1;
          if (asked === 1) {
            await route.abort("internetdisconnected");
            return;
          }
        }
        await route.continue();
      });
      await desk.reload();
      await desk.locator(APP).waitFor();
      await desk.unrouteAll({ behavior: "ignoreErrors" });
      expect(asked).toBeGreaterThan(1);
      expect(problems).toStrictEqual([]);
      await desk.context().close();
    },
    LATE
  );

  it(
    "opens a page that lost only the answer to the first thing it asks for",
    async () => {
      const desk = await ownerPage();
      const answers: number[] = [];
      // As after five losses in a row: the page waits 30 s to start over, and
      // the app has 20 s to open. It can only open with the state that comes.
      await desk.evaluate(() => {
        sessionStorage.setItem("tucano:first-state-tries", "5");
      });
      await desk.route("**/rpc?*", async (route) => {
        if (!opens(route.request())) {
          await route.continue();
          return;
        }
        await route.abort("internetdisconnected");
        // The page has heard of the loss, and the server gets it all the same.
        const answer = await route.fetch();
        answers.push(answer.status());
      });
      await desk.reload();
      await desk.locator(APP).waitFor();
      await desk.unrouteAll({ behavior: "ignoreErrors" });
      expect(answers).toContain(204);
      expect(problems).toStrictEqual([]);
      await desk.context().close();
    },
    LATE
  );

  it("counts no form another site sends, and opens nothing with a secret it planted", async () => {
    const mine = { do: "email", email: ANA_NEW };
    const had = smtp.mails.length;
    const refused = await Promise.all([
      post(mine, {}),
      post(mine, { origin: "https://evil.example.com" }),
      post(mine, { origin: "null" }),
      fetch(`${server.url}/sign-in`, {
        body: JSON.stringify(mine),
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example.com",
        },
        method: "POST",
      }),
      fetch(`${server.url}/sign-in`, {
        body: JSON.stringify(mine),
        headers: { "content-type": "text/plain" },
        method: "POST",
      }),
    ]);
    expect(refused.map(({ status }) => status)).toStrictEqual([
      403, 403, 403, 403, 415,
    ]);
    expect(refused.flatMap((r) => r.headers.getSetCookie())).toStrictEqual([]);
    expect(smtp.mails).toHaveLength(had);
  });

  it(
    "gives nothing to whoever planted the secret of a request in someone's browser",
    async () => {
      const origin = server.url;
      const mine = { do: "email", email: CAIO };
      await server.admin.query(
        `INSERT INTO invites (hash, role, created_by, created_at, expires_at, email)
         SELECT 'planted', 'member', id, 0, 9999999999999, $1 FROM people WHERE active LIMIT 1`,
        [CAIO]
      );
      const first = await post(mine, { origin });
      expect(first.headers.getSetCookie()[0]).toMatch(
        /HttpOnly; SameSite=Strict; Path=\//u
      );
      const cookie = cookieOf(first, "popos-signin");
      const proof = { code: await codeTo(CAIO, 0), do: "code" };
      // They type the code of the planted request, and only they hold the proof.
      const proved = await post(proof, { cookie, origin });
      const own = cookieOf(proved, "popos-signin");
      expect(own).not.toBe(cookie);
      const asked = await fetch(origin, {
        headers: { accept: "text/html", cookie: own },
      });
      const shown = /name="shown" value="(?<mark>[^"]+)"/u.exec(
        await asked.text()
      );
      const name = {
        do: "join",
        name: "Caio Alves",
        shown: shown?.groups?.mark ?? "",
      };
      const taken = await post(name, { cookie, origin });
      expect(cookieOf(taken, "tucano")).toBe("");
      const joined = await post(name, { cookie: own, origin });
      expect(cookieOf(joined, "tucano")).not.toBe("");
    },
    LATE
  );

  it(
    "brings nobody in by an invite its page didn't show",
    async () => {
      await inviteAt(1, EVA, "member");
      const page = await newPage(390);
      await signIn(page, EVA);
      await page.getByText("Você entra como Membro").waitFor();
      await shoot(page, "phone-join-role");
      await inviteAt(2, EVA, "admin");
      await page.locator("#name").fill("Eva Nunes");
      await page.locator("#about").fill("Compras");
      await page.keyboard.press("Enter");
      const changed = page.getByRole("alert").getByText("O convite mudou");
      await changed.waitFor();
      await page.getByText("Você entra como Admin").waitFor();
      await expect(rolesOf("Eva Nunes")).resolves.toStrictEqual([]);
      await expect(page.locator("#name").inputValue()).resolves.toBe(
        "Eva Nunes"
      );
      await expect(page.locator("#about").inputValue()).resolves.toBe(
        "Compras"
      );
      await shoot(page, "phone-join-changed");
      // A name that is someone's: what changed is still said.
      await page.locator("#name").fill("Ana Prado");
      await page.keyboard.press("Enter");
      await page.locator("#err").waitFor();
      await expect(changed.count()).resolves.toBe(1);
      await expect(
        page.getByText("Você entra como Admin").count()
      ).resolves.toBe(1);
      await shoot(page, "phone-join-changed-name");
      await page.locator("#name").fill("Eva Nunes");
      await page.keyboard.press("Enter");
      await page.locator(APP).waitFor();
      await expect(rolesOf("Eva Nunes")).resolves.toStrictEqual(["admin"]);
      await page.context().close();
    },
    LATE
  );

  it(
    "brings nobody in by an invite the desktop app didn't show, whatever its version",
    async () => {
      await inviteAt(1, FABIO, "member");
      const { code, flow } = await appCode(FABIO);
      const used = await app().use(flow, code, "pt");
      if (used.status !== "join") {
        throw new Error(`The code answered ${used.status}`);
      }
      expect(used.invite.joinsAs).toContain("Membro");
      await inviteAt(2, FABIO, "admin");
      const join = async (held: string) =>
        await app().join(held, "Fabio Reis", "", "pt");
      const other = await join(used.flow);
      // An app from before this keeps what it had, and never gets past here.
      await expect(join(used.flow)).resolves.toStrictEqual(other);
      await expect(rolesOf("Fabio Reis")).resolves.toStrictEqual([]);
      if (other.status !== "changed") {
        throw new Error(`The name answered ${other.status}`);
      }
      expect(other.invite.joinsAs).toContain("Admin");
      const joined = await join(other.flow);
      expect(joined).toMatchObject({ status: "in" });
      // The answer may get lost, and the person says it again.
      await expect(join(other.flow)).resolves.toStrictEqual(joined);
      await expect(rolesOf("Fabio Reis")).resolves.toStrictEqual(["admin"]);
    },
    LATE
  );

  it(
    "lets in who sends the name or the code again because the answer never came",
    async () => {
      await inviteAt(1, GIL, "member");
      const door = await losingDoor(server.url);
      const atCode = async (): Promise<Page> => {
        const page = await newPage();
        const had = mailsTo(GIL).length;
        await page.goto(door.url);
        await page.locator("#email").fill(GIL);
        await page.keyboard.press("Enter");
        await page.locator("#code").fill(await codeTo(GIL, had));
        return page;
      };
      const enterInVain = async (page: Page): Promise<void> => {
        const lost = door.loseNext();
        await page.keyboard.press("Enter");
        await lost;
      };
      // The browser gives up on the first answer when the form goes again.
      const enterTwice = async (page: Page): Promise<void> => {
        await enterInVain(page);
        await page.keyboard.press("Enter");
        await page.locator(APP).waitFor();
        await page.context().close();
      };
      try {
        const guest = await atCode();
        await enterInVain(guest);
        await guest.keyboard.press("Enter");
        await guest.locator("#name").fill("Gil Souza");
        await enterTwice(guest);
        await expect(rolesOf("Gil Souza")).resolves.toStrictEqual(["member"]);
        await expect(devicesOf(GIL)).resolves.toBe(1);

        await enterTwice(await atCode());
        await expect(devicesOf(GIL)).resolves.toBe(2);

        // The page opened again before the answer: it asks for the code as it did,
        // and the same one lets them in on the device it had made.
        // Not reload(): it fails with the form it gives up on, still waiting.
        const hasty = await atCode();
        const typed = await hasty.locator("#code").inputValue();
        await enterInVain(hasty);
        await hasty.goto(door.url);
        await expect(hasty.locator("#email").count()).resolves.toBe(0);
        await hasty.locator("#code").fill(typed);
        await hasty.keyboard.press("Enter");
        await hasty.locator(APP).waitFor();
        await hasty.context().close();
        await expect(devicesOf(GIL)).resolves.toBe(3);

        // The answer came, and the form went again before the page changed.
        const { origin } = new URL(server.url);
        const had = mailsTo(GIL).length;
        const asked = await post({ do: "email", email: GIL }, { origin });
        const form = { code: await codeTo(GIL, had), do: "code" };
        const cookie = cookieOf(asked, "popos-signin");
        const first = await post(form, { cookie, origin });
        const key = cookieOf(first, "tucano");
        const second = await post(form, { cookie: key, origin });
        expect([second.status, second.headers.get("location")]).toStrictEqual([
          303,
          "./",
        ]);
        await expect(devicesOf(GIL)).resolves.toBe(4);
        // Once that device is signed out, its key opens nothing here either.
        const out = await fetch(`${server.url}/sign-out`, {
          headers: { cookie: key, origin },
          method: "POST",
        });
        expect(out.status).toBe(204);
        const late = await post(form, { cookie: key, origin });
        expect(late.status).toBe(400);
      } finally {
        await door.close();
      }
    },
    LATE
  );

  it(
    "gives the desktop app the same key for the same code sent again",
    async () => {
      await server.admin.query("DELETE FROM email_limits");
      const devices = await devicesOf(GIL);
      const { code, flow } = await appCode(GIL);
      const first = await app().use(flow, code, "pt");
      expect(first).toMatchObject({ status: "in" });
      await expect(app().use(flow, code, "pt")).resolves.toStrictEqual(first);
      await expect(devicesOf(GIL)).resolves.toBe(devices + 1);
    },
    LATE
  );

  it(
    "takes the desktop app of someone invited to the same name for the same code sent again",
    async () => {
      await inviteAt(1, HELO, "member");
      const { code, flow } = await appCode(HELO);
      const first = await app().use(flow, code, "pt");
      expect(first).toMatchObject({ status: "join" });
      await expect(app().use(flow, code, "pt")).resolves.toStrictEqual(first);
      const wrong = code === "111111" ? "222222" : "111111";
      for (const said of [wrong, code]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
        await expect(app().use(flow, said, "pt")).resolves.toStrictEqual({
          status: "gone",
        });
      }
      const proof = first.status === "join" ? first.flow : "";
      await expect(
        app().join(proof, "Helo Dias", "", "pt")
      ).resolves.toMatchObject({ status: "in" });
    },
    LATE
  );

  it("answers the same for an address it knows and one it doesn't", async () => {
    // The tests before asked for this one more often than a stranger may.
    await server.admin.query("DELETE FROM email_limits");
    const known = await answersTo(ANA_NEW);
    await expect(answersTo(NOBODY)).resolves.toBe(known);
    expect(known).toContain("it pode entrar aqui");
    expect(mailsTo(NOBODY)).toHaveLength(0);
  });

  it(
    "opens with the desktop app's own words, also after the server starts again",
    async () => {
      await expect(app().hello()).resolves.toMatchObject({ email: true });
      const { code, flow } = await appCode(BIA);
      await server.stop();
      await server.start(settings());
      const other = await app().ask(BIA, "pt");
      const elsewhere =
        other.status === "sent" && other.flow !== undefined
          ? await app().use(other.flow, code, "pt")
          : undefined;
      expect(elsewhere?.status).toBe("wrong");
      const used = await app().use(flow, code, "pt");
      if (used.status !== "in") {
        throw new Error(`The code answered ${used.status}`);
      }
      const opened = await fetch(server.url, {
        headers: { accept: "text/html", cookie: `tucano=${used.key}` },
      });
      expect(opened.status).toBe(200);
      const { rows } = await server.admin.query<{ label: string }>(
        "SELECT label FROM person_keys ORDER BY created_at DESC LIMIT 1"
      );
      expect(rows[0]?.label).toMatch(/Mac da Ana/u);
      // Another code ends the request, and then the right one opens nothing.
      const another = code === "000000" ? "111111" : "000000";
      for (const said of [another, code]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
        await expect(app().use(flow, said, "pt")).resolves.toMatchObject({
          status: "gone",
        });
      }
    },
    LATE
  );

  it(
    "emails an invite to whoever it is for, once it knows the address people open",
    async () => {
      await server.stop();
      await server.start({ ...settings(), TUCANO_URL: `${SITE}/` });
      const desk = await ownerPage();
      await openPeople(desk);
      await desk.getByRole("button", { name: "Convidar" }).first().click();
      const form = desk.locator(".modal");
      await form.locator("input[type=email]").fill(DUDA);
      await form.locator("select").selectOption("all");
      await form.getByRole("button", { name: "Criar convite" }).click();
      await desk.locator(".invite-ready .note").getByText(DUDA).waitFor();
      await shoot(desk, "invite-emailed");
      await desk.getByRole("button", { name: "copiar só o link" }).click();
      const invite = await desk.evaluate(
        async () => await navigator.clipboard.readText()
      );
      await desk.getByRole("button", { name: "Pronto" }).click();
      await waitFor("the invite's message", () => mailsTo(DUDA).length > 0);
      const [told] = mailsTo(DUDA);
      expect(told?.text.split("\n")).toContain(SITE);
      // Whoever has the link comes in, so it is not in there.
      const secret = new URL(invite).searchParams.get("invite") ?? "";
      expect(secret).not.toBe("");
      expect(told?.text).not.toContain(secret);
      // The app opened by the link says what they join as, as the page does.
      const words = await app().invite(secret, "pt");
      expect(words === false ? undefined : words?.joinsAs).toContain("Membro");
      // The page says so by itself.
      await desk.getByText("E-mail enviado").waitFor();
      await shoot(desk, "invite-list-emailed");
      await desk.context().close();
    },
    LATE
  );

  it(
    "offers no email without an SMTP server, and won't start with half of one",
    async () => {
      await server.stop();
      await expect(
        server.start({ ...settings(), TUCANO_SMTP_FROM: "" })
      ).rejects.toThrow(/TUCANO_SMTP_FROM/u);
      await server.start({});
      const page = await newPage(390);
      await page.goto(server.url);
      await page.getByText("abra o convite que mandaram").waitFor();
      await expect(page.locator("form").count()).resolves.toBe(0);
      await shoot(page, "phone-no-email");
      await expect(app().hello()).resolves.toMatchObject({ email: false });
      const asked = await post(
        { do: "email", email: ANA_NEW },
        { origin: server.url }
      );
      expect(asked.status).toBe(503);
      // Who is already in stays in, and is offered no address to set.
      const desk = await ownerPage();
      await desk.getByRole("button", { name: "Pessoas e papéis" }).click();
      await desk.getByRole("button", { name: "Convidar" }).waitFor();
      await expect(
        desk.locator('[data-testid="my-email"]').count()
      ).resolves.toBe(0);
    },
    LATE
  );

  it("wrote no address or code in a log or a web address", () => {
    const codes = smtp.mails.flatMap(({ code }) => code ?? []);
    expect(codes.length).toBeGreaterThan(8);
    const kept = [server.log(), ...visited].join("\n");
    for (const secret of [
      ANA,
      ANA_NEW,
      ANA_NEXT,
      BIA,
      CAIO,
      DUDA,
      EVA,
      FABIO,
      GIL,
      HELO,
      NOBODY,
      "%40",
      "hush-hush",
      ...codes,
    ]) {
      expect(kept).not.toContain(secret);
    }
    expect(problems).toStrictEqual([]);
  });
});
