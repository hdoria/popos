// The invite someone reads after the code sent by email, at the page and at the
// desktop app (docs/adr/0013), without a database: which one each shows, and
// what it brings back with the name. That the server accepts no other is
// test/postgres-email-sign-in.test.ts, and the whole way is
// test/postgres-email-web.test.ts, on the built server.
import { createServer } from "node:http";

import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";

import { emailSecrets } from "../src/core/postgres/email-secrets";
import { EmailSignIn } from "../src/core/postgres/email-sign-in";
import type { Offer } from "../src/core/postgres/email-sign-in";
import { PostgresPeople } from "../src/core/postgres/people";
import { Door } from "../src/main/door";
import { ServerDoor } from "../src/main/server-door";
import { DEFAULT_PAGE_BRAND } from "../src/server/brand";
import { signInDoorPage, signInPost } from "../src/server/sign-in-http";
import { langOf, setLang } from "../src/shared/lang";

setLang(langOf("en-US"));

const pool = new Pool();
const emails = new EmailSignIn(pool, {
  kick: () => {
    // Nothing is sent here.
  },
  people: new PostgresPeople(pool),
  secrets: emailSecrets(Buffer.alloc(32), "installation"),
});
const flowOf = vi.spyOn(emails, "flow");
const asks = vi.spyOn(emails, "ask");
const invite = vi.spyOn(emails, "invite");
const join = vi.spyOn(emails, "join");
const use = vi.spyOn(emails, "use");
vi.spyOn(emails, "remember").mockResolvedValue("r".repeat(43));
const SENT = {
  email: "caio@example.com",
  expiresAt: 0,
  flow: "f".repeat(43),
  resendAt: 0,
  status: "sent",
} as const;

const SECRET = "s".repeat(43);
const KEY = `p_${"k".repeat(43)}`;
const BIAS: Offer = {
  info: { access: "all", by: "Bia", name: "Caio", role: "member" },
  shown: "b".repeat(43),
};
const ANAS: Offer = {
  info: { access: "all", by: "Ana", name: "Caio", role: "admin" },
  shown: "a".repeat(43),
};
const AS_MEMBER = "Bia invited you. You join as a Member";
const AS_ADMIN = "Ana invited you. You join as an Admin";
const CHANGED = "The invite changed while this page was open";
const TAKEN = "That name is taken";

const server = createServer((req, res) => {
  const visit = {
    door: {
      base: "/",
      brand: DEFAULT_PAGE_BRAND,
      company: false,
      emails,
      langOf: () => "en" as const,
      me: async () => await Promise.resolve(here),
    },
    ip: "203.0.113.7",
    req,
    res,
  };
  void (req.method === "POST"
    ? signInPost(visit)
    : signInDoorPage(visit, null, false));
});
let origin = "";
// Whoever is signed in on the browser that asks.
let here: object | undefined;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const at = server.address();
  origin =
    at === null || typeof at === "string" ? "" : `http://127.0.0.1:${at.port}`;
});

beforeEach(() => {
  here = undefined;
  join.mockReset();
  use.mockReset();
  flowOf.mockResolvedValue({
    email: "caio@example.com",
    expiresAt: 0,
    lang: "en",
    proven: true,
    resendAt: 0,
  });
  invite.mockResolvedValue(BIAS);
});

afterAll(async () => {
  await new Promise((resolve) => {
    server.close(resolve);
  });
});

const cookie = `popos-signin=${SECRET}`;
const firstPage = async (): Promise<string> => {
  const answer = await fetch(origin, { headers: { cookie } });
  return await answer.text();
};
const hiddenIn = (html: string, name: string): string | undefined =>
  new RegExp(`name="${name}" value="([^"]*)"`, "u").exec(html)?.[1];

// Sends a page's form as a browser does: what it hides, and what was typed.
async function send(html: string, name: string): Promise<string> {
  const hidden = ["do", "lang", "shown", "changed"].flatMap((field) => {
    const value = hiddenIn(html, field);
    return value === undefined ? [] : [[field, value]];
  });
  const answer = await fetch(`${origin}/sign-in`, {
    body: new URLSearchParams([...hidden, ["name", name], ["about", "Buys"]]),
    headers: { cookie, origin },
    method: "POST",
    redirect: "manual",
  });
  return await answer.text();
}
const lastShown = (): string | undefined => join.mock.lastCall?.[2].shown;

test("says from the first page who invited them and as what, and brings back which invite that was", async () => {
  const html = await firstPage();
  expect(html).toContain(AS_MEMBER);
  expect(html).not.toContain(CHANGED);
  join.mockResolvedValue({ error: TAKEN });
  const again = await send(html, "Caio Reis");
  expect(lastShown()).toBe(BIAS.shown);
  expect(again).toContain(TAKEN);
  expect(again).toContain(AS_MEMBER);
  expect(again).not.toContain(CHANGED);
});

test("comes back with the invite of now, a word about it and what they typed", async () => {
  const html = await firstPage();
  join.mockResolvedValue({ changed: ANAS });
  const other = await send(html, "Caio Reis");
  expect(other).toContain(CHANGED);
  expect(other).toContain(AS_ADMIN);
  expect(other).toContain('value="Caio Reis"');
  expect(other).toContain('value="Buys"');
  await send(other, "Caio Reis");
  expect(lastShown()).toBe(ANAS.shown);
});

test("keeps the word about it, and the role, while the name is put right", async () => {
  const html = await firstPage();
  join.mockResolvedValue({ changed: ANAS });
  let page = await send(html, "Caio Reis");
  invite.mockResolvedValue(ANAS);
  join.mockResolvedValue({ error: TAKEN });
  for (const name of ["", "Ana Prado"]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each sends the page before
    page = await send(page, name);
    expect(page).toContain(TAKEN);
    expect(page).toContain(CHANGED);
    expect(page).toContain(AS_ADMIN);
  }
});

test("says so too when the invite changes right after the name is refused", async () => {
  const html = await firstPage();
  join.mockResolvedValue({ error: TAKEN });
  invite.mockResolvedValue(ANAS);
  const page = await send(html, "Ana Prado");
  expect(page).toContain(CHANGED);
  expect(page).toContain(AS_ADMIN);
});

test("says nothing of a change when no invite is left", async () => {
  const html = await firstPage();
  join.mockResolvedValue({ error: "gone" });
  invite.mockResolvedValue({ info: {} });
  const page = await send(html, "Caio Reis");
  expect(page).toContain("This invite no longer works");
  expect(page).not.toContain(CHANGED);
});

test("makes no markup of the name of whoever invites", async () => {
  const by = "<img src=x onerror=alert(1)>";
  invite.mockResolvedValue({
    info: { access: "picked", by, role: "member" },
    shown: BIAS.shown,
  });
  const html = await firstPage();
  expect(html).toContain("&lt;img");
  expect(html).not.toContain("<img src=x");
});

const sendsForm = async (
  fields: Record<string, string>,
  held = ""
): Promise<Response> =>
  await fetch(`${origin}/sign-in`, {
    body: new URLSearchParams(fields),
    headers: { cookie: held, origin },
    method: "POST",
    redirect: "manual",
  });

const FORMS: Record<string, string>[] = [
  { code: "123456", do: "code" },
  { do: "join", name: "Caio Reis", shown: BIAS.shown },
];

// The key came and the page didn't change yet: the form goes again with the key,
// and without the request it had.
test.each(FORMS)(
  "takes who is already in on to the app when the form goes again: $do",
  async (form) => {
    here = { name: "Caio Reis" };
    const again = await sendsForm(form);
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe("./");
    expect(again.headers.getSetCookie()).toStrictEqual([]);
    expect(use).not.toHaveBeenCalled();
    expect(join).not.toHaveBeenCalled();
  }
);

test.each(FORMS)(
  "answers as always when nobody is in, or when the browser still has a request: $do",
  async (form) => {
    flowOf.mockResolvedValue(undefined);
    use.mockResolvedValue({ status: "gone" });
    join.mockResolvedValue({ error: "gone" });
    const stranger = await sendsForm(form);
    expect(stranger.status).toBe(400);
    here = { name: "Caio Reis" };
    const late = await sendsForm(form, `popos-signin=${SECRET}`);
    expect(late.status).toBe(400);
  }
);

// The code may have been used, have run out, or be of a request that is gone: the
// page doesn't tell which, so what it says is true of them all.
const OVER: Record<string, string>[] = [
  { code: "654321", do: "code" },
  { do: "resend" },
];

test.each(OVER)(
  "says the code no longer works and starts at the address once the request is over: $do",
  async (form) => {
    flowOf.mockResolvedValue(undefined);
    use.mockResolvedValue({ status: "gone" });
    const answer = await sendsForm(form, cookie);
    expect(answer.status).toBe(400);
    const html = await answer.text();
    expect(html).toContain("That code no longer works. Ask for another one.");
    expect(html).toContain('name="email"');
  }
);

// The request is read after the answer: a refusal of one already used ends it, and
// there is no code of it left to ask for.
test("starts at the address when the name is refused on a request that is over", async () => {
  join.mockImplementation(async () => {
    flowOf.mockResolvedValue(undefined);
    return await Promise.resolve({ error: "gone" });
  });
  const answer = await sendsForm(
    { do: "join", name: "Caio Reis", shown: BIAS.shown },
    cookie
  );
  expect(answer.status).toBe(400);
  const html = await answer.text();
  expect(html).toContain('name="email"');
  expect(html).not.toContain('name="code"');
});

const app = (): ServerDoor =>
  new ServerDoor(origin, { name: "Mac", platform: "macos" });

// The app at the name: an address, a code, and an invite waiting for it.
async function atName(): Promise<{ door: Door; kept: string[] }> {
  const kept: string[] = [];
  asks.mockResolvedValue(SENT);
  use.mockResolvedValue({ flow: SECRET, status: "join" });
  const door = new Door({
    canKeep: () => true,
    changed: () => {
      // No page is drawn here.
    },
    door: app,
    keep: async (_origin, key) => await Promise.resolve(kept.push(key)),
    lang: () => "en",
    server: () => origin,
  });
  vi.spyOn(ServerDoor.prototype, "hello").mockResolvedValue({
    email: true,
    name: "Pomar",
  });
  await door.act({ do: "email", email: "caio@example.com" });
  await door.act({ code: "123456", do: "code" });
  return { door, kept };
}

test("shows the app the other invite and waits for another yes", async () => {
  const { door, kept } = await atName();
  expect(door.view().text).toContain(AS_MEMBER);
  expect(door.view().note).toBeUndefined();

  join.mockResolvedValue({ changed: ANAS });
  const typed = { about: "Buys", person: "Caio Reis" };
  const other = await door.act({ do: "join", ...typed });
  expect(join.mock.lastCall?.[0]).toBe(SECRET);
  expect(lastShown()).toBe(BIAS.shown);
  expect(other.note).toContain(CHANGED);
  expect(other.text).toContain(AS_ADMIN);
  expect(other.error).toBeUndefined();
  expect(other.fields.map(({ value }) => value)).toStrictEqual([
    "Caio Reis",
    "Buys",
  ]);
  expect(kept).toStrictEqual([]);

  join.mockResolvedValue({ error: TAKEN });
  const taken = await door.act({ do: "join", ...typed });
  expect(lastShown()).toBe(ANAS.shown);
  expect(taken.error).toBe(TAKEN);
  expect(taken.note).toContain(CHANGED);
  expect(taken.text).toContain(AS_ADMIN);
});

test("leaves the invite of a link on screen when the answer to an earlier yes comes late", async () => {
  const { door } = await atName();
  const answers: ((late: { changed: Offer }) => void)[] = [];
  join.mockReturnValue(
    new Promise((resolve) => {
      answers.push(resolve);
    })
  );
  const yes = door.act({ do: "join", person: "Caio Reis" });
  await vi.waitFor(() => {
    expect(join).toHaveBeenCalledOnce();
  });
  vi.spyOn(ServerDoor.prototype, "invite").mockResolvedValueOnce({ by: "Lia" });
  await door.openInvite("https://other.example.com", "c".repeat(32));
  const opened = door.view();
  expect(opened.text).toContain("Lia");

  answers[0]?.({ changed: ANAS });
  await yes;
  expect(door.view()).toStrictEqual(opened);
});

test("opens for the app with the key it is given", async () => {
  const { door, kept } = await atName();
  join.mockResolvedValue({
    invite: {
      about: "",
      createdAt: 0,
      createdBy: "p1",
      expiresAt: 1,
      id: "i1",
      role: "member",
    },
    key: KEY,
    person: { about: "", id: "p2", name: "Caio Reis", role: "member" },
  });
  await door.act({ do: "join", person: "Caio Reis" });
  expect(kept).toStrictEqual([KEY]);
});

// What an app from before this does: it gives back the `flow` it got with the
// code whatever comes after, and shows `message`.
const old = async (flow: string): Promise<[number, unknown]> => {
  const answer = await fetch(`${origin}/sign-in`, {
    body: JSON.stringify({ do: "join", flow, person: "Caio Reis" }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  const said: unknown = await answer.json();
  return [answer.status, said];
};

test("never lets an app already installed accept an invite it didn't show, and says the way out", async () => {
  use.mockResolvedValue({ flow: SECRET, status: "join" });
  const used = await app().use("f".repeat(43), "123456", "en");
  const flow = used.status === "join" ? used.flow : "";
  expect(flow).toMatch(/^[\w-]{16,256}$/u);
  join.mockResolvedValue({ changed: ANAS });
  const [status, said] = await old(flow);
  // It takes any other status for a server that didn't answer.
  expect(status).toBe(400);
  expect(JSON.stringify(said)).toMatch(
    /"message":"The invite changed[^"]*“Use another email”/u
  );
  await old(flow);
  expect(lastShown()).toBe(BIAS.shown);
  // One that proved the address before the server was updated.
  await old(SECRET);
  expect(join.mock.lastCall?.[0]).toBe(SECRET);
  expect(lastShown()).toBe("");
});

// The request it held ends with the new one, or a proof nobody asks for any more
// would stay good for half an hour.
test("tells which request the app had when it asks for another code, invite or not", async () => {
  asks.mockResolvedValue(SENT);
  for (const flow of [SECRET, SECRET + BIAS.shown]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
    await app().ask("caio@example.com", "en", flow);
    expect(asks.mock.lastCall?.[1]).toBe(SECRET);
  }
});
