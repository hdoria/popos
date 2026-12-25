// Signing in with the company's account at the door (docs/adr/0014):
//   GET  /sign-in/company           on to the provider's page, to sign in or,
//                                   with a ticket from the app, to link
//   GET  /sign-in/company/callback  where the provider sends people back to
//   POST /sign-in/company/link      the yes that links the account shown
//
// What the browser must bring back is in a cookie of ten minutes, sealed by this
// server. It is Lax, unlike the other sign-in cookies: the provider's page is
// another site, and it is the one that sends the browser back.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { OidcProblem } from "../core/oidc/problem";
import type {
  CameBack,
  PostgresCompanySignIn,
} from "../core/postgres/company-sign-in";
import { inLang } from "../shared/lang";
import type { Lang } from "../shared/lang";
import type { PageBrand } from "./brand";
import { companyPage, STATUS } from "./company-sign-in-page";
import type { CompanyAnswer } from "./company-sign-in-page";
import { body, sameOrigin } from "./guard";
import type { Doors } from "./guard";
import { browserName, deviceLabel } from "./pair-codes";
import { cookieFor, htmlPage, prefetching } from "./pair-http";
import { back, cookie, empty, setCookie } from "./sign-in-http";

const START = "/sign-in/company";
// The one address the provider is told to send people back to.
export const COMPANY_CALLBACK = `${START}/callback`;

const COOKIE = "company";
const VISIT_SECONDS = 10 * 60;
const MAX_BODY = 8 * 1024;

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
    v.res.setHeader("retry-after", String(VISIT_SECONDS));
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

// ---------- there ----------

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
    ticket !== null && me ? { me, ticket } : undefined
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
// stranger can make up as many as they like.
const mayBeGuess = (came: CameBack): boolean =>
  came.status === "failed" &&
  !["client", "timeout", "unreachable"].includes(came.problem);

// Each way back counts before the provider is asked, so that many at once count
// too, and is taken back unless it may have been a guess. Undefined: the address
// has to wait. Those that arrived together were all let in before any counted,
// so this looks again, with nothing to wait for between looking and counting.
async function counted(
  { door, ip }: CompanyVisit,
  comeBack: () => Promise<CameBack>
): Promise<CameBack | undefined> {
  if (door.doors.blocked("company", ip)) {
    return undefined;
  }
  door.doors.fail("company", ip);
  let guess = false;
  try {
    const came = await comeBack();
    guess = mayBeGuess(came);
    return came;
  } finally {
    if (!guess) {
      door.doors.forgive("company", ip);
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
        label: deviceLabel(
          browserName(req.headers["user-agent"] ?? ""),
          "browser"
        ),
        me,
        said: {
          code: said("code"),
          error: said("error"),
          issuer: said("iss"),
          state: said("state"),
        },
        visit,
      })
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
  } else {
    show(v, lang, { said: came.status === "stale" ? "again" : came.status });
  }
}

// ---------- yes, that one is mine ----------

async function confirm(v: CompanyVisit): Promise<void> {
  const { door, req, res } = v;
  // A browser says where every form comes from: one that doesn't is refused.
  if (!sameOrigin(req) || req.headers.origin === undefined) {
    empty(res, 403);
    return;
  }
  let fields: URLSearchParams;
  try {
    fields = new URLSearchParams(await body(req, MAX_BODY));
  } catch {
    empty(res, 400);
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

const ROUTES = new Map([
  [`GET ${START}`, leave],
  [`GET ${COMPANY_CALLBACK}`, cameBack],
  [`POST ${START}/link`, confirm],
]);

export const isCompanyPath = (pathname: string): boolean =>
  pathname === START || pathname.startsWith(`${START}/`);

export async function companySignIn(v: CompanyVisit): Promise<void> {
  const route = ROUTES.get(`${v.req.method ?? ""} ${v.url.pathname}`);
  if (!route) {
    empty(v.res, 404);
    return;
  }
  if (v.door.doors.blocked("company", v.ip)) {
    show(v, v.door.langOf(v.req, undefined), { said: "limited" });
    return;
  }
  await route(v);
}
