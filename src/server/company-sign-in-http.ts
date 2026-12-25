// Signing in with the company's account at the door (docs/adr/0014):
//   GET  /sign-in/company           on to the provider's page, to sign in, to
//                                   accept the invite whose code it brings or,
//                                   with a ticket from the app, to link
//   GET  /sign-in/company/callback  where the provider sends people back to
//   POST /sign-in/company/link      the yes that links the account shown
//   POST /sign-in/company/join      the name of someone new, with an invite
//
// What the browser must bring back is in a cookie of ten minutes, sealed by this
// server. It is Lax, unlike the other sign-in cookies: the provider's page is
// another site, and it is the one that sends the browser back. Someone new who is
// back gets a second one, Strict, that their page's form is no good without.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { OidcProblem } from "../core/oidc/problem";
import { JOIN_MS } from "../core/postgres/company-sign-in";
import type {
  CameBack,
  Joined,
  Leaving,
  PostgresCompanySignIn,
} from "../core/postgres/company-sign-in";
import { inLang } from "../shared/lang";
import type { Lang } from "../shared/lang";
import type { PageBrand } from "./brand";
import { companyPage, companyWay, STATUS } from "./company-sign-in-page";
import type { CompanyAnswer } from "./company-sign-in-page";
import { sameOrigin, WINDOW_MS } from "./guard";
import type { Door, Doors } from "./guard";
import { browserName, deviceLabel } from "./pair-codes";
import { cookieFor, htmlPage, prefetching } from "./pair-http";
import { back, cookie, empty, setCookie } from "./sign-in-http";
import { formText } from "./too-large";

const START = "/sign-in/company";
// The one address the provider is told to send people back to.
export const COMPANY_CALLBACK = `${START}/callback`;
const JOIN = `${START}/join`;

const COOKIE = "company";
const VISIT_SECONDS = 10 * 60;
const JOIN_COOKIE = "company-join";
const JOIN_SECONDS = JOIN_MS / 1000;
const MAX_BODY = 12 * 1024;

// Whoever is signed in on a browser.
export interface Here {
  device: string;
  name: string;
  personId: string;
}

export interface CompanyDoor {
  // The folder this server answers in (src/shared/base-path.ts).
  base: string;
  brand: PageBrand;
  company: PostgresCompanySignIn;
  doors: Doors;
  langOf: (req: IncomingMessage, picked: unknown) => Lang;
  // Their account there changed: their open pages read it again.
  linked: (personId: string) => void;
  me: (req: IncomingMessage) => Promise<Here | undefined>;
}

export interface CompanyVisit {
  door: CompanyDoor;
  ip: string;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
}

function show(v: CompanyVisit, lang: Lang, answer: CompanyAnswer): void {
  const home = v.url.pathname === START ? "../" : "../../";
  const { brand } = v.door;
  const html = inLang(lang, () => companyPage({ brand, home, lang }, answer));
  if (answer.said === "limited") {
    v.res.setHeader("retry-after", String(WINDOW_MS / 1000));
  }
  htmlPage(v.res, html, STATUS[answer.said]);
}

function failed(v: CompanyVisit, lang: Lang, problem: OidcProblem): void {
  // Only the kind of failure: never the code, the account or its words.
  // oxlint-disable-next-line no-console -- the server's log is its output
  console.error("[server] company sign-in failed:", problem);
  if (problem === "refused" || problem === "untrusted") {
    show(v, lang, { said: "again" });
  } else {
    const down = problem === "timeout" || problem === "unreachable";
    show(v, lang, { said: down ? "later" : "setup" });
  }
}

const browserLabel = (req: IncomingMessage): string =>
  deviceLabel(browserName(req.headers["user-agent"] ?? ""), "browser");

// ---------- there ----------

const leaving = (
  me: Here | undefined,
  ticket: string | null,
  invite: string | null
): Leaving => {
  if (me && ticket !== null) {
    return { me, ticket };
  }
  return invite === null ? undefined : { invite };
};

async function leave(v: CompanyVisit): Promise<void> {
  const { door, req, res, url } = v;
  // A browser that only asks ahead would spend the person's own visit.
  if (prefetching(req)) {
    empty(res, 503);
    return;
  }
  const lang = door.langOf(req, url.searchParams.get("lang"));
  const ticket = url.searchParams.get("link");
  const me = await door.me(req);
  if (ticket === null && me) {
    back(res, "../");
    return;
  }
  if (ticket !== null && !me) {
    show(v, lang, { said: "elsewhere" });
    return;
  }
  const left = await door.company.leave(
    leaving(me, ticket, url.searchParams.get("invite"))
  );
  if (left.status === "go") {
    const kept = `${lang}~${left.visit}`;
    back(res, left.url, [setCookie(req, COOKIE, kept, VISIT_SECONDS, "Lax")]);
  } else if (left.status === "failed") {
    failed(v, lang, left.problem);
  } else {
    show(v, lang, { said: left.status === "off" ? "off" : "elsewhere" });
  }
}

// ---------- and back ----------

// A provider that is down, or doesn't take this server's own id or secret, says
// nothing about who is asking. Any other failure may be a code made up, and a
// stranger can make up as many as they like. So may be an invite that isn't one.
const mayBeGuess = (came: CameBack): boolean =>
  came.status === "gone" ||
  (came.status === "failed" &&
    !["client", "timeout", "unreachable"].includes(came.problem));

// As at the invite's own form: whoever doesn't come in may be guessing. Not who
// has come in already, and only said yes again.
const notIn = (done: Joined): boolean =>
  done.status !== "in" && done.status !== "enough";

// The name is counted with the invite's own form: a mistyped one never keeps out
// the people of the same office, who only sign in.
const doorAt = ({ url }: CompanyVisit): Door =>
  url.pathname === JOIN ? "join" : "company";

// Each try counts before anything is asked of the provider or of the database,
// so that many at once count too, and is taken back unless it may have been a
// guess. Undefined: the address has to wait. Those that arrived together were
// all let in before any counted, so this looks again, with nothing to wait for
// between looking and counting.
async function counted<T>(
  v: CompanyVisit,
  attempt: () => Promise<T>,
  isGuess: (answer: T) => boolean
): Promise<T | undefined> {
  const { ip } = v;
  const { doors } = v.door;
  const at = doorAt(v);
  if (doors.blocked(at, ip)) {
    return undefined;
  }
  doors.fail(at, ip);
  let guess = false;
  try {
    const answer = await attempt();
    guess = isGuess(answer);
    return answer;
  } finally {
    if (!guess) {
      doors.forgive(at, ip);
    }
  }
}

async function cameBack(v: CompanyVisit): Promise<void> {
  const { door, req, res, url } = v;
  const { picked, visit } =
    /^(?<picked>[a-z]+)~(?<visit>.+)$/u.exec(cookie(req, COOKIE) ?? "")
      ?.groups ?? {};
  const lang = door.langOf(req, picked);
  // It served once, whatever comes of it.
  const gone = setCookie(req, COOKIE, "", 0, "Lax");
  res.setHeader("set-cookie", gone);
  const me = await door.me(req);
  const said = (name: string): string | null => url.searchParams.get(name);
  const came = await counted(
    v,
    async () =>
      await door.company.back({
        label: browserLabel(req),
        me,
        said: {
          code: said("code"),
          error: said("error"),
          issuer: said("iss"),
          state: said("state"),
        },
        visit,
      }),
    mayBeGuess
  );
  if (!came) {
    show(v, lang, { said: "limited" });
  } else if (came.status === "in") {
    back(res, "../../", [cookieFor(req, came.key, door.base), gone]);
  } else if (came.status === "failed") {
    failed(v, lang, came.problem);
  } else if (came.status === "confirm") {
    const { account, proof } = came;
    show(v, lang, {
      person: me?.name ?? "",
      proof,
      said: "confirm",
      ...(account === undefined ? {} : { account }),
    });
  } else if (came.status === "join") {
    // Signed in meanwhile, in another tab: the invite is for someone who isn't.
    if (me) {
      back(res, "../../", [gone]);
      return;
    }
    const { secret, status, ...welcome } = came;
    // What whoever invited them wrote comes first, as on the invite's own page.
    const name = came.info.name ?? came.name;
    res.setHeader("set-cookie", [
      gone,
      setCookie(req, JOIN_COOKIE, secret, JOIN_SECONDS),
    ]);
    show(v, lang, {
      ...welcome,
      said: status,
      ...(name === undefined ? {} : { name }),
    });
  } else {
    show(v, lang, { said: came.status === "stale" ? "again" : came.status });
  }
}

// ---------- the two forms ----------

async function fieldsOf(v: CompanyVisit): Promise<URLSearchParams | undefined> {
  const { req, res } = v;
  // A browser says where every form comes from: one that doesn't is refused.
  if (!sameOrigin(req) || req.headers.origin === undefined) {
    empty(res, 403);
    return undefined;
  }
  const text = await formText(req, res, MAX_BODY);
  return text === undefined ? undefined : new URLSearchParams(text);
}

// Yes, that account is mine.
async function confirm(v: CompanyVisit): Promise<void> {
  const { door, req } = v;
  const fields = await fieldsOf(v);
  if (!fields) {
    return;
  }
  const lang = door.langOf(req, fields.get("lang"));
  const me = await door.me(req);
  if (!me) {
    show(v, lang, { said: "elsewhere" });
    return;
  }
  const done = await door.company.confirm(me, fields.get("proof"));
  if (done.status === "linked") {
    const { account } = done;
    door.linked(me.personId);
    show(v, lang, {
      said: "linked",
      ...(account === undefined ? {} : { account }),
    });
  } else {
    show(v, lang, { said: done.status === "stale" ? "again" : "taken" });
  }
}

// Someone new said their name.
async function join(v: CompanyVisit): Promise<void> {
  const { door, req, res } = v;
  const fields = await fieldsOf(v);
  if (!fields) {
    return;
  }
  const lang = door.langOf(req, fields.get("lang"));
  // Signed in meanwhile, by a second click or in another tab.
  if (await door.me(req)) {
    back(res, "../../", [setCookie(req, JOIN_COOKIE, "", 0)]);
    return;
  }
  const about = fields.get("about") ?? "";
  const name = fields.get("name") ?? "";
  const proof = fields.get("proof") ?? "";
  const done = await counted(
    v,
    async () =>
      await door.company.join({
        about,
        label: browserLabel(req),
        lang,
        name,
        proof,
        secret: cookie(req, JOIN_COOKIE),
      }),
    notIn
  );
  if (!done) {
    show(v, lang, { said: "limited" });
  } else if (done.status === "in") {
    back(res, "../../", [
      cookieFor(req, done.key, door.base),
      setCookie(req, JOIN_COOKIE, "", 0),
    ]);
  } else if (done.status === "again" || done.status === "changed") {
    // What they typed stays, with what is wrong or with the other invite. That
    // it changed stays too, while they put the name right.
    const { status, ...page } = done;
    show(v, lang, {
      about,
      changed: status === "changed" || fields.get("changed") === "yes",
      name,
      proof,
      ...page,
      said: "join",
    });
  } else if (done.status === "enough") {
    // Their account is linked, and no answer with a key reached this browser. On
    // to the provider's page, from a page of its own: this one's policy keeps a
    // form from being sent on to another site. Its cookie stays, for a yes that
    // is still on its way.
    res.setHeader("refresh", `0; url=${companyWay("../", lang)}`);
    show(v, lang, { said: "onward" });
  } else {
    show(v, lang, { said: done.status === "stale" ? "again" : done.status });
  }
}

const ROUTES = new Map([
  [`GET ${START}`, leave],
  [`GET ${COMPANY_CALLBACK}`, cameBack],
  [`POST ${START}/link`, confirm],
  [`POST ${JOIN}`, join],
]);

export const isCompanyPath = (pathname: string): boolean =>
  pathname === START || pathname.startsWith(`${START}/`);

export async function companySignIn(v: CompanyVisit): Promise<void> {
  const route = ROUTES.get(`${v.req.method ?? ""} ${v.url.pathname}`);
  if (!route) {
    empty(v.res, 404);
    return;
  }
  if (v.door.doors.blocked(doorAt(v), v.ip)) {
    show(v, v.door.langOf(v.req, undefined), { said: "limited" });
    return;
  }
  await route(v);
}
