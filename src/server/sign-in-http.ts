// Signing in by email at the door (docs/adr/0013): the page a browser reads
// when it isn't signed in, POST /sign-in from its forms, and the same in JSON
// for the desktop app.
//
// A browser holds the secret of its request in a cookie another site can
// neither send nor plant, and its forms count only from this origin, so nobody
// signs someone else's browser in as themselves. Every request gets a new
// secret, and so does an address once proved: one planted before opens nothing.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { Wrong } from "../core/postgres/email-codes";
import type { EmailSignIn, Flow } from "../core/postgres/email-sign-in";
import { KNOWN_MS } from "../core/postgres/known-browsers";
import { inLang, isLang, L } from "../shared/lang";
import type { Lang } from "../shared/lang";
import { signInEmail } from "../shared/sign-in-email";
import type { InviteInfo } from "../shared/types";
import type { PageBrand } from "./brand";
import { forgettingPage } from "./forget-texts";
import { BASE_HEADERS, sameOrigin } from "./guard";
import { browserName, deviceLabel } from "./pair-codes";
import { cookieFor, htmlPage } from "./pair-http";
import { roleLine } from "./people";
import { askedFrom } from "./sign-in-email";
import { signInPage } from "./sign-in-page";
import type { SignInStep } from "./sign-in-page";
import { formText } from "./too-large";

export interface SignInDoor {
  // The folder this server answers in (src/shared/base-path.ts).
  base: string;
  brand: PageBrand;
  // Whether people may come in with the company's account too (docs/adr/0014).
  company: boolean;
  // Unset on a server with no SMTP server: nobody signs in by email there.
  emails?: EmailSignIn | undefined;
  langOf: (req: IncomingMessage, picked: unknown) => Lang;
  // Whoever is signed in on the browser that asks.
  me: (req: IncomingMessage) => Promise<object | undefined>;
}

export interface Visit {
  door: SignInDoor;
  ip: string;
  req: IncomingMessage;
  res: ServerResponse;
}

type Fields = Partial<
  Record<
    | "about"
    | "changed"
    | "code"
    | "do"
    | "email"
    | "flow"
    | "lang"
    | "name"
    | "person"
    | "platform"
    | "shown",
    string
  >
>;
const FIELDS = [
  "about",
  "changed",
  "code",
  "do",
  "email",
  "flow",
  "lang",
  "name",
  "person",
  "platform",
  "shown",
] as const;

const MAX_BODY = 8 * 1024;
const LONGEST = 1000;
const FLOW_SECONDS = 40 * 60;

// The path answers a program before anyone signs in: whose server this is, and
// whether it takes emails.
export interface ServerHello {
  email: boolean;
  name: string;
  server: "popos";
}

// ---------- cookies ----------

const secure = (req: IncomingMessage): boolean =>
  req.headers["x-forwarded-proto"] === "https";
const cookieName = (req: IncomingMessage, name: string): string =>
  secure(req) ? `__Host-popos-${name}` : `popos-${name}`;

export function cookie(req: IncomingMessage, name: string): string | undefined {
  const prefix = `${cookieName(req, name)}=`;
  return (req.headers.cookie ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .find((pair) => pair.startsWith(prefix))
    ?.slice(prefix.length);
}

// `sameSite`: Lax for the one that must come back with someone another site
// sends here (company-sign-in-http.ts).
export const setCookie = (
  req: IncomingMessage,
  name: string,
  value: string,
  seconds: number,
  sameSite: "Lax" | "Strict" = "Strict"
): string =>
  `${cookieName(req, name)}=${value}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=${seconds}${secure(req) ? "; Secure" : ""}`;

// ---------- answers ----------

const json = (res: ServerResponse, status: number, value: unknown): void => {
  res
    .writeHead(status, {
      ...BASE_HEADERS,
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    })
    .end(JSON.stringify(value));
};

export const empty = (res: ServerResponse, status: number): void => {
  res.writeHead(status, BASE_HEADERS).end();
};

export function back(
  res: ServerResponse,
  to: string,
  cookies: readonly string[] = []
): void {
  res
    .writeHead(303, {
      ...BASE_HEADERS,
      "cache-control": "no-store",
      location: to,
      ...(cookies.length > 0 ? { "set-cookie": [...cookies] } : {}),
    })
    .end();
}

const seconds = (until: number): number =>
  Math.max(0, Math.ceil((until - Date.now()) / 1000));

const limitedText = (retryAt: number): string =>
  L("shared.signIn.limited", { minutes: Math.ceil(seconds(retryAt) / 60) });

const wrongText = ({ left }: Wrong): string =>
  left > 0
    ? L("shared.signIn.wrongCode", { left })
    : L("shared.signIn.noTriesLeft");

// ---------- the page ----------

async function stepOf(
  door: SignInDoor,
  secret: string | undefined,
  flow: Flow | undefined
): Promise<SignInStep> {
  if (!door.emails) {
    return { step: "no-email" };
  }
  if (!flow) {
    return { step: "email" };
  }
  return flow.proven
    ? { ...(await door.emails.invite(secret)), step: "join" }
    : { email: flow.email, resendIn: seconds(flow.resendAt), step: "code" };
}

function show(
  v: Visit,
  lang: Lang,
  step: SignInStep,
  o: { error?: string; forgets?: boolean; removed?: boolean; status: number }
): void {
  const html = inLang(lang, () =>
    signInPage(
      {
        brand: v.door.brand,
        company: v.door.company,
        error: o.error,
        lang,
        removed: o.removed,
      },
      step
    )
  );
  (o.forgets === true ? forgettingPage : htmlPage)(v.res, html, o.status);
}

// GET / with no one signed in, for a browser. It is refused all the same: what
// asks as a program reads the 401 it always did (src/server/index.ts).
export async function signInDoorPage(
  v: Visit,
  picked: string | null,
  removed: boolean
): Promise<void> {
  const secret = cookie(v.req, "signin");
  const flow = await v.door.emails?.flow(secret);
  const lang =
    flow && !isLang(picked) ? flow.lang : v.door.langOf(v.req, picked);
  // Someone signed in gets this page too, when their address has wrong keys
  // waiting and a link adds one more (guard.ts). What they wrote stays.
  const forgets = (await v.door.me(v.req)) === undefined;
  const step = await stepOf(v.door, secret, flow);
  show(v, lang, step, { forgets, removed, status: 401 });
}

// ---------- what was posted ----------

// Undefined: it was refused, and there is nothing left to answer.
async function fieldsOf(
  v: Visit,
  isForm: boolean
): Promise<Fields | undefined> {
  const text = await formText(v.req, v.res, MAX_BODY);
  if (text === undefined) {
    return undefined;
  }
  let sent: Record<string, unknown> = {};
  try {
    const parsed: unknown = isForm
      ? Object.fromEntries(new URLSearchParams(text))
      : JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) {
      sent = { ...parsed };
    }
  } catch {
    empty(v.res, 400);
    return undefined;
  }
  return Object.fromEntries(
    FIELDS.flatMap((name) => {
      const value = sent[name];
      return typeof value === "string" ? [[name, value.slice(0, LONGEST)]] : [];
    })
  );
}

interface Posted extends Visit {
  emails: EmailSignIn;
  fields: Fields;
  lang: Lang;
}

// ---------- a browser's forms ----------

function atEmail(p: Posted, email: string, error: string, status = 400): void {
  show(p, p.lang, { email, step: "email" }, { error, status });
}

async function atSameStep(p: Posted, error: string, status = 400) {
  const secret = cookie(p.req, "signin");
  const flow = await p.emails.flow(secret);
  show(p, p.lang, await stepOf(p.door, secret, flow), { error, status });
}

async function formAsk(p: Posted, typed: string): Promise<void> {
  const email = signInEmail(typed);
  if (email === undefined) {
    atEmail(
      p,
      typed,
      inLang(p.lang, () => L("shared.signIn.badEmail"))
    );
    return;
  }
  const secret = cookie(p.req, "signin");
  const asked = await p.emails.ask(
    {
      device: askedFrom.browser(p.req.headers["user-agent"]),
      email,
      ip: p.ip,
      known: cookie(p.req, "known"),
      lang: p.lang,
    },
    secret
  );
  if (asked.status === "limited") {
    const error = inLang(p.lang, () => limitedText(asked.retryAt));
    if (p.fields.do === "resend") {
      await atSameStep(p, error, 429);
    } else {
      atEmail(p, typed, error, 429);
    }
    return;
  }
  back(
    p.res,
    `./?lang=${p.lang}`,
    asked.status === "sent"
      ? [setCookie(p.req, "signin", asked.flow, FLOW_SECONDS)]
      : []
  );
}

// In: this browser's own key, and the secret that says it signed in here before.
async function formIn(p: Posted, key: string): Promise<void> {
  const known = await p.emails.remember(key, cookie(p.req, "known"));
  back(p.res, "./", [
    cookieFor(p.req, key, p.door.base),
    setCookie(p.req, "signin", "", 0),
    setCookie(p.req, "known", known, KNOWN_MS / 1000),
  ]);
}

// Already in, by an answer that came just before: the browser kept the key and let
// go of its request, and the form went again before the page changed.
async function alreadyIn(p: Posted): Promise<boolean> {
  const asking = cookie(p.req, "signin") !== undefined;
  if (asking || (await p.door.me(p.req)) === undefined) {
    return false;
  }
  back(p.res, "./", []);
  return true;
}

const browserLabel = (p: Posted): string =>
  deviceLabel(browserName(p.req.headers["user-agent"] ?? ""), "browser");

async function formCode(p: Posted): Promise<void> {
  if (await alreadyIn(p)) {
    return;
  }
  const secret = cookie(p.req, "signin");
  const flow = await p.emails.flow(secret);
  const used = await p.emails.use(secret, p.fields.code, browserLabel(p));
  if (used.status === "in") {
    await formIn(p, used.key);
  } else if (used.status === "join") {
    back(
      p.res,
      `./?lang=${p.lang}`,
      used.flow === undefined
        ? []
        : [setCookie(p.req, "signin", used.flow, FLOW_SECONDS)]
    );
  } else if (used.status === "wrong") {
    const error = inLang(p.lang, () => wrongText(used));
    if (used.left > 0) {
      await atSameStep(p, error);
    } else {
      atEmail(p, flow?.email ?? "", error);
    }
  } else {
    const error = inLang(p.lang, () => L("shared.signIn.late"));
    atEmail(p, "", error);
  }
}

async function formJoin(p: Posted): Promise<void> {
  if (await alreadyIn(p)) {
    return;
  }
  const secret = cookie(p.req, "signin");
  const { about, changed, name = "", shown } = p.fields;
  const joined = await p.emails.join(secret, name, {
    about,
    label: browserLabel(p),
    lang: p.lang,
    shown,
  });
  if ("key" in joined) {
    await formIn(p, joined.key);
    return;
  }
  const typed = { name, ...(about === undefined ? {} : { about }) };
  if ("changed" in joined) {
    const step = { ...joined.changed, ...typed, changed: true };
    show(p, p.lang, { ...step, step: "join" }, { status: 400 });
    return;
  }
  // As it is after the answer: one that was used, and refused now, is gone.
  const step = await stepOf(p.door, secret, await p.emails.flow(secret));
  show(
    p,
    p.lang,
    step.step === "join"
      ? {
          ...step,
          ...typed,
          // Still, or only now, since the name was refused.
          changed: changed !== undefined || step.shown !== shown,
        }
      : step,
    { error: joined.error, status: 400 }
  );
}

async function formChange(p: Posted): Promise<void> {
  await p.emails.forget(cookie(p.req, "signin"));
  back(p.res, `./?lang=${p.lang}`, [setCookie(p.req, "signin", "", 0)]);
}

async function formEmail(p: Posted): Promise<void> {
  await formAsk(p, p.fields.email ?? "");
}

async function formResend(p: Posted): Promise<void> {
  const flow = await p.emails.flow(cookie(p.req, "signin"));
  if (flow) {
    await formAsk(p, flow.email);
    return;
  }
  const error = inLang(p.lang, () => L("shared.signIn.late"));
  atEmail(p, "", error);
}

const FORMS = new Map<string | undefined, (p: Posted) => Promise<void>>([
  ["change", formChange],
  ["code", formCode],
  ["email", formEmail],
  ["join", formJoin],
  ["resend", formResend],
]);

// ---------- the desktop app's JSON ----------

// What the app shows of an invite before the name: never who else is there.
const inviteWords = (p: Posted, info: InviteInfo) => {
  const { about, by, name, role } = info;
  return {
    ...(about === undefined ? {} : { about }),
    ...(by === undefined ? {} : { by }),
    joinsAs: inLang(p.lang, () => roleLine(info, p.door.brand.name)),
    ...(name === undefined ? {} : { name }),
    role,
  };
};

// Once the address is proved, an app's `flow` is the request's secret with the
// invite it was told of right after. Every app gives it back as it came, so the
// server knows what each one showed, the ones already installed too.
const SECRET_LENGTH = 43;
const heldBy = ({ flow = "" }: Fields) => ({
  secret: flow.slice(0, SECRET_LENGTH),
  shown: flow.slice(SECRET_LENGTH),
});

async function jsonAsk(p: Posted): Promise<void> {
  const email = signInEmail(p.fields.email);
  if (email === undefined) {
    json(p.res, 400, { error: "email" });
    return;
  }
  const asked = await p.emails.ask(
    {
      device: askedFrom.app(p.fields.platform, p.door.brand.name),
      email,
      ip: p.ip,
      lang: p.lang,
    },
    heldBy(p.fields).secret
  );
  if (asked.status === "limited") {
    json(p.res, 429, { error: "limited", retryIn: seconds(asked.retryAt) });
    return;
  }
  json(p.res, 200, {
    email: asked.email,
    expiresIn: seconds(asked.expiresAt),
    resendIn: seconds(asked.resendAt),
    ...(asked.status === "sent" ? { flow: asked.flow } : {}),
  });
}

async function jsonCode(p: Posted): Promise<void> {
  const { code, name, platform } = p.fields;
  const { secret } = heldBy(p.fields);
  const used = await p.emails.use(secret, code, deviceLabel(name, platform));
  if (used.status === "in") {
    json(p.res, 200, { key: used.key });
  } else if (used.status === "join") {
    const proved = used.flow ?? secret;
    const { info, shown } = await p.emails.invite(proved);
    if (shown === undefined) {
      json(p.res, 410, { error: "gone" });
    } else {
      json(p.res, 200, { flow: proved + shown, join: inviteWords(p, info) });
    }
  } else if (used.status === "wrong") {
    json(p.res, 400, { error: "code", left: used.left });
  } else {
    json(p.res, 410, { error: "gone" });
  }
}

async function jsonJoin(p: Posted): Promise<void> {
  const { about, name, person, platform } = p.fields;
  const { secret, shown } = heldBy(p.fields);
  const label = deviceLabel(name, platform);
  const more = { about, label, lang: p.lang, shown };
  const joined = await p.emails.join(secret, person, more);
  if ("key" in joined) {
    json(p.res, 200, { key: joined.key });
  } else if ("changed" in joined) {
    // An app from before this shows only `message` and keeps the `flow` it had,
    // still for the invite it showed. A new code is how it gets to the other.
    json(p.res, 400, {
      error: "changed",
      flow: secret + joined.changed.shown,
      join: inviteWords(p, joined.changed.info),
      message: inLang(p.lang, () =>
        L("server.signIn.changedInApp", {
          button: L("shared.signIn.changeEmail"),
        })
      ),
    });
  } else {
    json(p.res, 400, { error: "join", message: joined.error });
  }
}

const PROGRAMS = new Map<string | undefined, (p: Posted) => Promise<void>>([
  ["code", jsonCode],
  ["email", jsonAsk],
  ["join", jsonJoin],
]);

// ---------- the door ----------

// GET /sign-in: a program learns whose server this is; a browser goes to the page.
export function signInHello(v: Visit): void {
  if (/application\/json/u.test(v.req.headers.accept ?? "")) {
    const { name } = v.door.brand;
    json(v.res, 200, {
      email: v.door.emails !== undefined,
      name,
      server: "popos",
    } satisfies ServerHello);
    return;
  }
  back(v.res, "./");
}

export async function signInPost(v: Visit): Promise<void> {
  const type = v.req.headers["content-type"] ?? "";
  const isForm = type.startsWith("application/x-www-form-urlencoded");
  if (!isForm && !type.startsWith("application/json")) {
    empty(v.res, 415);
    return;
  }
  // A browser says where every form comes from: one that doesn't is refused.
  if (!sameOrigin(v.req) || (isForm && v.req.headers.origin === undefined)) {
    empty(v.res, 403);
    return;
  }
  const fields = await fieldsOf(v, isForm);
  if (!fields) {
    return;
  }
  const lang = v.door.langOf(v.req, fields.lang);
  const { emails } = v.door;
  if (!emails) {
    if (isForm) {
      show(v, lang, { step: "no-email" }, { status: 503 });
    } else {
      json(v.res, 503, { error: "no-email" });
    }
    return;
  }
  const answer = (isForm ? FORMS : PROGRAMS).get(fields.do);
  if (!answer) {
    empty(v.res, 400);
    return;
  }
  await answer({ ...v, emails, fields, lang });
}
