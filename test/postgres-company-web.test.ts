// Signing in with the company's account on the built server (docs/adr/0014),
// from outside: in Chromium and over HTTP as another site would, with an
// identity provider of the tests' own on 127.0.0.1. Needs `npm run build`,
// Chromium (Playwright) and Docker: runs only with POSTGRES_PROOF=1.
// COMPANY_SHOTS=<folder> keeps pictures of what it saw.
import { existsSync } from "node:fs";
import path from "node:path";

import { chromium } from "playwright";
import type { Browser, Locator, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { FakeOidc } from "./helpers/fake-oidc";
import { withoutFirstSetup } from "./helpers/first-setup";

const LATE = 120_000;
const SHOTS = process.env.COMPANY_SHOTS ?? "";
const APP = ".composer__field textarea";
const MINE = '[data-testid="my-company-account"]';
const PROVIDER = '[data-testid="company-provider"]';
const WAY_IN = "Entrar com a conta da empresa";
const ANA = { email: "ana@pomar.example.com", name: "Ana", sub: "ana-0001" };
const BIA = { email: "bia@pomar.example.com", name: "Bia", sub: "bia-0002" };
const CAIO = { email: "caio@pomar.example.com", name: "Caio", sub: "caio-3" };
const DORA = { email: "dora@pomar.example.com", name: "Dora", sub: "dora-4" };

let server: BuiltServer;
let provider: FakeOidc;
let browser: Browser;
// What went wrong on the pages, and every address of this server they asked for.
const problems: string[] = [];
const visited: string[] = [];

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

// Signs a page in as the owner with the link the operator's command prints.
async function ownerPage(width?: number): Promise<Page> {
  const link = /^http\S+$/mu.exec(server.command("pair"))?.[0] ?? "";
  const page = await newPage(width);
  await page.goto(link);
  await page.locator("form button").first().click();
  await page.locator(APP).waitFor();
  return page;
}

async function openPeople(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Pessoas e papéis" }).click();
  await page.getByText("Quem tem acesso agora").waitFor();
}

const button = (at: Locator | Page, name: string): Locator =>
  at.getByRole("button", { exact: true, name });

async function typeProvider(page: Page, issuer: string): Promise<void> {
  const form = page.locator(".modal");
  await form.locator("input[name=issuer]").fill(issuer);
  await form.locator("input[name=client]").fill(provider.clientId);
  await form.locator("input[name=secret]").fill(provider.clientSecret ?? "");
  await button(form, "Conferir e salvar").click();
}

// The cookie an answer sets, as the next request sends it. Empty: none.
const cookieOf = (answer: Response, name: string): string =>
  answer.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith(`${name}=`))
    ?.split(";", 1)[0] ?? "";

const get = async (at: string, cookie = ""): Promise<Response> =>
  await fetch(new URL(at, `${server.url}/`), {
    headers: { accept: "text/html", "accept-language": "pt-BR", cookie },
    redirect: "manual",
  });

// A browser that left for the provider's page: what it keeps, and the state it
// must bring back.
async function left(): Promise<{ cookie: string; state: string }> {
  const answer = await get("sign-in/company");
  const to = new URL(answer.headers.get("location") ?? "", server.url);
  expect(to.origin).toBe(provider.issuer);
  return {
    cookie: cookieOf(answer, "popos-company"),
    state: to.searchParams.get("state") ?? "",
  };
}

// An invite as its link has it: whoever is signed in makes them in the app.
async function inviteCode(email?: string): Promise<string> {
  const { rows } = await server.admin.query<{ id: string }>(
    "SELECT id FROM people WHERE role = 'owner'"
  );
  const { code } = await new PostgresAdministration(server.admin).createInvite(
    rows[0]?.id ?? "",
    { role: "member", ...(email === undefined ? {} : { email }) }
  );
  return code;
}

const ready = builtServerReady && existsSync(chromium.executablePath());

describe.skipIf(!ready)("the company's account on the built server", () => {
  beforeAll(async () => {
    provider = await FakeOidc.start();
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start({
      TUCANO_CONNECTOR_INTERNAL_ORIGINS: provider.issuer,
    });
    await withoutFirstSetup(server.admin);
    browser = await chromium.launch({ headless: true });
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
    await server?.clean();
    await provider?.stop();
  }, LATE);

  it(
    "offers nothing until the owner connects a provider",
    async () => {
      const door = await get("");
      expect(door.status).toBe(401);
      await expect(door.text()).resolves.not.toContain(WAY_IN);
      const start = await get("sign-in/company");
      expect(start.status).toBe(404);
      expect(start.headers.get("location")).toBeNull();
      const desk = await ownerPage();
      await openPeople(desk);
      await expect(desk.locator(MINE).count()).resolves.toBe(0);
      await desk.context().close();
    },
    LATE
  );

  it(
    "is connected by the owner, who links their account and signs in with it",
    async () => {
      const desk = await ownerPage();
      await openPeople(desk);
      await button(desk, "Conectar provedor").click();
      const form = desk.locator(".modal");
      await expect(form.locator("input[readonly]").inputValue()).resolves.toBe(
        `${server.url}/sign-in/company/callback`
      );
      await shoot(desk, "company-connect");
      await typeProvider(desk, `${provider.issuer}/nowhere`);
      await form.getByRole("alert").getByText("OpenID Connect").waitFor();
      await shoot(desk, "company-connect-wrong");
      await typeProvider(desk, provider.issuer);
      await form.waitFor({ state: "detached" });
      const kept = desk.locator(PROVIDER);
      await kept.getByText("ninguém vinculou a conta ainda").waitFor();

      // The page already open offers it by itself.
      provider.account = ANA;
      const mine = desk.locator(MINE);
      await shoot(desk, "company-connected");
      await button(mine, "Vincular").click();
      await desk.getByText("Vincular esta conta?").waitFor();
      await desk.getByText(ANA.email).waitFor();
      await shoot(desk, "company-confirm");
      await button(desk, "Vincular esta conta").click();
      await desk.getByText("Conta vinculada").waitFor();
      await shoot(desk, "company-linked");
      await desk.getByRole("link", { name: /^Voltar para/u }).click();
      await desk.locator(APP).waitFor();
      await openPeople(desk);
      await mine.getByText(`Você pode entrar com ${ANA.email}`).waitFor();
      await kept.getByText("1 pessoa vinculou a conta").waitFor();
      await shoot(desk, "company-mine");
      await desk.context().close();

      const phone = await newPage(390);
      await phone.goto(server.url);
      await phone.getByRole("link", { name: WAY_IN }).waitFor();
      await shoot(phone, "phone-door");
      await phone.getByRole("link", { name: WAY_IN }).click();
      await phone.locator(APP).waitFor();
      expect(new URL(phone.url()).pathname).toBe("/");
      const cookies = await phone.context().cookies(server.url);
      expect(cookies.map(({ name }) => name)).toStrictEqual(["tucano"]);
      expect(cookies[0]).toMatchObject({ httpOnly: true, sameSite: "Lax" });
      await phone.context().close();
    },
    LATE
  );

  it(
    "tells whoever nobody here linked what to do, in the page's language",
    async () => {
      provider.account = BIA;
      const phone = await newPage(390);
      await phone.goto(`${server.url}/?lang=en`);
      await phone
        .getByRole("link", { name: "Sign in with the company's account" })
        .click();
      await phone
        .getByText("That account doesn't open anything here")
        .waitFor();
      await expect(phone.textContent("body")).resolves.not.toContain(BIA.email);
      await phone.goto(server.url);
      await phone.getByRole("link", { name: WAY_IN }).click();
      await phone.getByText("Essa conta não abre nada aqui").waitFor();
      await shoot(phone, "phone-stranger");
      await phone.getByRole("link", { name: /^Voltar para/u }).click();
      await phone.getByRole("link", { name: WAY_IN }).waitFor();
      await expect(phone.context().cookies(server.url)).resolves.toStrictEqual(
        []
      );
      await phone.context().close();
    },
    LATE
  );

  it(
    "lets whoever was invited in with it, by the invite's link",
    async () => {
      const code = await inviteCode(CAIO.email);
      // Another account at the company: it can't, and isn't told whose it is.
      provider.account = DORA;
      const phone = await newPage(390);
      await phone.goto(`${server.url}/?invite=${code}`);
      await shoot(phone, "phone-invite");
      await phone.getByRole("link", { name: WAY_IN }).click();
      await phone
        .getByText("Essa conta não pode aceitar este convite")
        .waitFor();
      await shoot(phone, "phone-uninvited");
      const said = await phone.textContent("body");
      expect(said).not.toContain(CAIO.email);
      expect(said).not.toContain("Ana Prado");

      provider.account = CAIO;
      await phone.goto(`${server.url}/?invite=${code}`);
      await phone.getByRole("link", { name: WAY_IN }).click();
      await phone.getByText(`entrar aqui com ${CAIO.email}`).waitFor();
      await expect(phone.locator("#name").inputValue()).resolves.toBe("Caio");
      await shoot(phone, "phone-join");
      await phone.locator("#name").fill("Ana Prado");
      await phone.getByRole("button", { name: "Entrar no time" }).click();
      await phone.getByRole("alert").waitFor();
      await shoot(phone, "phone-join-wrong");
      await phone.locator("#name").fill("Caio Reis");
      await phone.getByRole("button", { name: "Entrar no time" }).click();
      await phone.locator(APP).waitFor();
      expect(new URL(phone.url()).pathname).toBe("/");
      const cookies = await phone.context().cookies(server.url);
      expect(cookies.map(({ name }) => name)).toStrictEqual(["tucano"]);
      await phone.context().close();

      // From then on it is their way in, and the invite is over.
      const desk = await newPage();
      await desk.goto(server.url);
      await desk.getByRole("link", { name: WAY_IN }).click();
      await desk.locator(APP).waitFor();
      await expect(desk.context().cookies(server.url)).resolves.toMatchObject([
        { name: "tucano" },
      ]);
      await desk.context().close();
      const late = await get(`?invite=${code}`);
      expect(late.status).toBe(410);
      await expect(late.text()).resolves.not.toContain("sign-in/company");
    },
    LATE
  );

  it(
    "lets them in from the sign-in page too, for the email the invite names",
    async () => {
      await inviteCode(DORA.email);
      provider.account = DORA;
      const desk = await newPage();
      await desk.goto(server.url);
      await desk.getByRole("link", { name: WAY_IN }).click();
      await desk.getByText(`entrar aqui com ${DORA.email}`).waitFor();
      await shoot(desk, "company-join");
      // Whoever invited makes another one while the page is open: it is shown
      // before it counts, what was typed stays, and a reload changes nothing.
      await inviteCode(DORA.email);
      await desk.locator("#name").fill("Dora Lins");
      await desk.locator("#about").fill("Compras");
      await desk.getByRole("button", { name: "Entrar no time" }).click();
      const note = desk.getByText("O convite mudou enquanto esta página");
      await note.waitFor();
      await desk.getByText("Você entra como Membro").waitFor();
      await shoot(desk, "company-join-changed");
      await desk.reload();
      await note.waitFor();
      await expect(desk.locator("#name").inputValue()).resolves.toBe(
        "Dora Lins"
      );
      await expect(desk.locator("#about").inputValue()).resolves.toBe(
        "Compras"
      );
      const named = async (): Promise<unknown[]> => {
        const { rows } = await server.admin.query<{ name: string }>(
          "SELECT name FROM people WHERE name LIKE 'Dora%'"
        );
        return rows;
      };
      await expect(named()).resolves.toStrictEqual([]);
      // Pressing Enter twice makes one person.
      await desk.locator("form.main").evaluate((form) => {
        if (form instanceof HTMLFormElement) {
          form.requestSubmit();
          form.requestSubmit();
        }
      });
      await desk.locator(APP).waitFor();
      await expect(named()).resolves.toStrictEqual([{ name: "Dora Lins" }]);

      const open = await inviteCode();
      const other = await newPage();
      await other.goto(`${server.url}/?invite=${open}`);
      await shoot(other, "company-invite");
      // Someone already in keeps their account, and the invite stays.
      await desk.goto(`${server.url}/sign-in/company?invite=${open}`);
      await desk.locator(APP).waitFor();
      await other.reload();
      await other.getByRole("link", { name: WAY_IN }).waitFor();
      await Promise.all(
        [desk, other].map(async (page) => {
          await page.context().close();
        })
      );
    },
    LATE
  );

  it(
    "takes the name only from the page that asked for it",
    async () => {
      const join = async (headers: Record<string, string>): Promise<number> => {
        const answer = await fetch(`${server.url}/sign-in/company/join`, {
          body: new URLSearchParams({ lang: "pt", name: "Eva", proof: "x" }),
          headers,
          method: "POST",
          redirect: "manual",
        });
        return answer.status;
      };
      await expect(join({})).resolves.toBe(403);
      await expect(join({ origin: "https://evil.example" })).resolves.toBe(403);
      const cookie = "popos-company-join=made-up";
      await expect(join({ cookie, origin: server.url })).resolves.toBe(410);
      // The door says nothing of an invite before someone comes back as someone.
      const answer = await get("sign-in/company?invite=made-up");
      expect(answer.status).toBe(303);
      expect(answer.headers.get("location")).toContain(provider.issuer);
      expect(answer.headers.get("location")).not.toContain("made-up");
    },
    LATE
  );

  it(
    "links nothing another site asks for, or without a page of the person's",
    async () => {
      const desk = await ownerPage();
      const [key] = await desk.context().cookies(server.url);
      const cookie = `tucano=${key?.value ?? ""}`;
      const link = async (headers: Record<string, string>): Promise<number> => {
        const answer = await fetch(`${server.url}/sign-in/company/link`, {
          body: new URLSearchParams({ lang: "pt", proof: "made up" }),
          headers: { cookie, ...headers },
          method: "POST",
          redirect: "manual",
        });
        return answer.status;
      };
      await expect(link({})).resolves.toBe(403);
      await expect(link({ origin: "https://evil.example" })).resolves.toBe(403);
      await expect(link({ origin: server.url })).resolves.toBe(410);
      const asked = provider.asked.length;
      for (const at of [
        "sign-in/company?link=",
        "sign-in/company?link=made-up",
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
        const answer = await get(at, cookie);
        expect(answer.status).toBe(403);
        expect(answer.headers.get("location")).toBeNull();
      }
      // Someone already in has nothing to do there.
      const start = await get("sign-in/company", cookie);
      expect(start.headers.get("location")).toBe("../");
      expect(provider.asked).toHaveLength(asked);
      await desk.context().close();
    },
    LATE
  );

  it(
    "asks the provider nothing for a way back nobody here started",
    async () => {
      const asked = provider.asked.length;
      const bare = await get("sign-in/company/callback?code=x&state=y");
      expect(bare.status).toBe(410);
      expect(bare.headers.get("cache-control")).toBe("no-store, no-transform");
      expect(provider.asked).toHaveLength(asked);
      const { cookie, state } = await left();
      const before = provider.asked.length;
      const other = await get(
        "sign-in/company/callback?code=x&state=y",
        cookie
      );
      expect(other.status).toBe(410);
      expect(provider.asked).toHaveLength(before);
      const no = await get(
        `sign-in/company/callback?error=access_denied&error_description=<b>words</b>&state=${state}`,
        cookie
      );
      expect(no.status).toBe(403);
      const said = await no.text();
      expect(said).toContain("A entrada não foi confirmada");
      expect(said).not.toContain("words");
      expect(cookieOf(no, "popos-company")).toBe("popos-company=");
    },
    LATE
  );

  it(
    "says to try later while the provider is down, and lets the other ways in work",
    async () => {
      const { cookie, state } = await left();
      provider.lies = {
        instead: (_path, res) => {
          res.socket?.destroy();
          return true;
        },
      };
      const answer = await get(
        `sign-in/company/callback?code=x&state=${state}`,
        cookie
      );
      provider.lies = {};
      expect(answer.status).toBe(503);
      await expect(answer.text()).resolves.toContain("Agora não deu");
      const desk = await ownerPage();
      await desk.context().close();
    },
    LATE
  );

  it(
    "ends with the person, and then with the owner",
    async () => {
      const desk = await ownerPage();
      await openPeople(desk);
      await button(desk.locator(MINE), "Desvincular").click();
      await button(desk.locator(MINE), "Vincular").waitFor();
      // Caio and Dora, who came in by an invite, still have theirs.
      await desk
        .locator(PROVIDER)
        .getByText("2 pessoas vincularam a conta")
        .waitFor();
      provider.account = ANA;
      const { cookie, state } = await left();
      await button(desk.locator(PROVIDER), "Desligar").click();
      await desk.locator(".modal").getByText("Os aparelhos").waitFor();
      await shoot(desk, "company-turn-off");
      await button(desk.locator(".modal"), "Desligar").click();
      await button(desk, "Conectar provedor").waitFor();
      await desk.locator(MINE).waitFor({ state: "detached" });
      const door = await get("");
      await expect(door.text()).resolves.not.toContain(WAY_IN);
      const late = await get(
        `sign-in/company/callback?code=x&state=${state}`,
        cookie
      );
      expect(late.status).toBe(410);
      await desk.context().close();
    },
    LATE
  );

  it(
    "stops an address that keeps making codes up, and only at this door",
    async () => {
      const desk = await ownerPage();
      await openPeople(desk);
      await button(desk, "Conectar provedor").click();
      await typeProvider(desk, provider.issuer);
      await desk.locator(PROVIDER).waitFor();
      const ways = await Promise.all(Array.from({ length: 25 }, left));
      // Some providers don't call a code they never gave a refused one.
      let odd = false;
      provider.lies = {
        instead: (at, res) => {
          if (at !== "/token") {
            return false;
          }
          odd = !odd;
          if (odd) {
            res
              .writeHead(400, { "content-type": "application/json" })
              .end('{"error":"invalid_request"}');
          }
          return odd;
        },
      };
      const asked = provider.asked.length;
      // A made-up key too, on every other one: it is looked for in the database
      // before the try counts.
      const key = `tucano=p_${"x".repeat(43)}`;
      // All at once: no more than twenty get as far as the provider.
      const tries = await Promise.all(
        ways.map(async (way, i) => {
          const answer = await get(
            `sign-in/company/callback?code=made-up&state=${way.state}`,
            i % 2 === 0 ? way.cookie : `${way.cookie}; ${key}`
          );
          return answer.status;
        })
      );
      provider.lies = {};
      expect(tries.filter((status) => status === 429)).toHaveLength(5);
      expect(tries.filter((status) => status === 410)).toHaveLength(10);
      const traded = provider.asked
        .slice(asked)
        .filter((what) => what === "POST /token");
      expect(traded).toHaveLength(20);
      const stopped = await get("sign-in/company");
      expect(stopped.status).toBe(429);
      expect(stopped.headers.get("retry-after")).toBe("600");
      const again = await ownerPage();
      await Promise.all(
        [desk, again].map(async (page) => {
          await page.context().close();
        })
      );
    },
    LATE
  );

  it("wrote no account, code or secret in its log or in an address", () => {
    const log = server.log();
    expect(log).toContain("company sign-in failed: refused");
    for (const secret of [
      ANA.email,
      ANA.sub,
      BIA.email,
      CAIO.email,
      CAIO.sub,
      DORA.email,
      "made-up",
      provider.clientSecret ?? "",
    ]) {
      expect(log).not.toContain(secret);
    }
    const here = visited.filter((url) => url.startsWith(server.url)).join("\n");
    expect(here).not.toContain(encodeURIComponent(ANA.email));
    expect(here).not.toContain(ANA.sub);
    expect(problems).toStrictEqual([]);
  });
});
