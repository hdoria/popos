// The page someone sees when this browser isn't signed in: their email, then
// the code sent to it, then their name when an invite waits for that address
// (docs/adr/0013). Without an SMTP server it only says how to come in. Light and
// dark, and the brand is this server's. It works without script: the one it may
// be sent with only empties the tab (forget-texts.ts).
import { L, LANGS, langName, tagOf } from "../shared/lang";
import type { Lang } from "../shared/lang";
import type { InviteInfo } from "../shared/types";
import { pageHead, pageMark } from "./brand";
import type { PageBrand } from "./brand";
import { esc, roleLine } from "./people";

export type SignInStep =
  | { email?: string; step: "email" }
  // `shown`: which invite this is, for the form to bring back. `changed`: it
  // isn't the one they were reading before.
  | {
      about?: string;
      changed?: boolean;
      info: InviteInfo;
      name?: string;
      shown?: string | undefined;
      step: "join";
    }
  | { email: string; resendIn: number; step: "code" }
  | { step: "no-email" };

export interface SignInPage {
  brand: PageBrand;
  // Whether the company's account opens it too (docs/adr/0014).
  company?: boolean | undefined;
  error?: string | undefined;
  lang: Lang;
  // This device's key was taken away.
  removed?: boolean | undefined;
}

const STYLE = `
:root{--bg:#f3f0ea;--card:#fffefb;--ink:#1d1a16;--ink2:#4a443c;--ink3:#6b655c;--line:#e8e3da;--field:#8f877a;--go:#c24a12;--go-ink:#a83c0c;--bad:#b3261e}
@media(prefers-color-scheme:dark){:root{--bg:#141312;--card:#22201e;--ink:#f3efe8;--ink2:#cfc8bd;--ink3:#a39b8f;--line:#34312d;--field:#7d766b;--go:#c24a12;--go-ink:#f08a52;--bad:#ff8a80}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:24px;padding:24px 16px}
main{width:100%;max-width:420px;background:var(--card);border-radius:22px;box-shadow:0 0 0 1px var(--line);padding:32px}
.brand-mark{margin-bottom:20px}
h1{margin:0;font-size:27px;line-height:1.2;font-weight:750;letter-spacing:-.015em;overflow-wrap:anywhere;text-wrap:balance}
p{margin:8px 0 0;color:var(--ink2);overflow-wrap:anywhere;text-wrap:pretty}
form{margin:0}form.main{display:grid;gap:16px;margin-top:24px}
.field{display:grid;gap:6px}label{font-size:14px;font-weight:600}label span{font-weight:400;color:var(--ink3)}
input:not([type=hidden]){width:100%;height:50px;border:1px solid var(--field);border-radius:12px;padding:0 14px;font:inherit;background:var(--card);color:var(--ink)}
input[aria-invalid]{border-color:var(--bad)}
input.code{height:60px;font-size:28px;font-weight:600;letter-spacing:.28em;font-variant-numeric:tabular-nums;padding-left:20px}
.wrap main .go{height:50px;border:0;border-radius:12px;font:inherit;font-weight:650;cursor:pointer;width:100%}
button{background:var(--go);color:#fff}
.wrap main a.go{display:grid;place-items:center;margin-top:16px;height:auto;min-height:50px;padding:12px;text-align:center;text-decoration:none;color:var(--ink);box-shadow:inset 0 0 0 1px var(--field)}
.wrap main a.alone{margin-top:24px;background:var(--go);color:#fff;box-shadow:none}
.wrap main .link{background:none;border:0;padding:0;min-height:44px;font:inherit;font-size:15px;color:var(--go-ink);text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.wrap main a.link{display:inline-flex;align-items:center}
.more{display:flex;flex-wrap:wrap;column-gap:20px;margin-top:12px;align-items:center}
.again{display:grid}.again>*{grid-area:1/1}.again span{color:var(--ink3);font-size:15px;align-self:center;animation:gone 0s var(--wait) forwards}
.again form{visibility:hidden;animation:here 0s var(--wait) forwards}
@keyframes here{to{visibility:visible}}@keyframes gone{to{visibility:hidden}}
:is(input,button,a):focus-visible{outline:2px solid var(--go-ink);outline-offset:2px}
.err,.note{margin:16px 0 0;padding:12px 14px;border-radius:12px;box-shadow:inset 0 0 0 1px var(--line);color:var(--ink)}
.err{color:var(--bad);font-weight:550;box-shadow:inset 0 0 0 1px currentColor}
.langs{display:flex;flex-wrap:wrap;justify-content:center;gap:4px 16px;font-size:14px;color:var(--ink3)}
.langs>*{padding:10px 0}.langs a{color:inherit}.langs strong{color:var(--ink);font-weight:600}
@media(max-width:480px){main{padding:24px 20px}}
`.replaceAll("\n", "");

const hidden = (name: string, value: string): string =>
  `<input type="hidden" name="${name}" value="${esc(value)}">`;

// One of the page's forms: what it asks for, and in which language to answer.
const form = (what: string, lang: Lang, inner: string, cls = ""): string =>
  `<form method="post" action="./sign-in"${cls ? ` class="${cls}"` : ""}>${hidden("do", what)}${hidden("lang", lang)}${inner}</form>`;

const go = (text: string): string =>
  `<button class="go" type="submit">${esc(text)}</button>`;

type Checked = Pick<SignInPage, "error">;

const wrong = (page: Checked): string =>
  page.error === undefined ? "" : ' aria-invalid="true" aria-describedby="err"';

export const wrongNote = (page: Checked): string =>
  page.error === undefined
    ? ""
    : `<p class="err" id="err" role="alert">${esc(page.error)}</p>`;

// The way in with the company's account: a link, so it takes no script. Alone,
// it is the page's one way in.
function companyLink(page: SignInPage, alone: boolean): string {
  const text = esc(L("shared.signIn.company"));
  return page.company === true
    ? `<a class="go${alone ? " alone" : ""}" href="./sign-in/company?lang=${esc(page.lang)}">${text}</a>`
    : "";
}

const change = (page: SignInPage, text: string): string =>
  form(
    "change",
    page.lang,
    `<button class="link" type="submit">${esc(text)}</button>`
  );

function emailStep(page: SignInPage, email: string): string {
  const field = `<div class="field"><label for="email">${esc(L("shared.signIn.email"))}</label><input id="email" name="email" type="email" inputmode="email" autocomplete="email" autocapitalize="none" spellcheck="false" maxlength="254" required autofocus value="${esc(email)}"${wrong(page)}></div>`;
  return form(
    "email",
    page.lang,
    field + go(L("shared.signIn.sendCode")),
    "main"
  );
}

function codeStep(page: SignInPage, resendIn: number): string {
  const field = `<div class="field"><label for="code">${esc(L("shared.signIn.code"))}</label><input id="code" class="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="\\s*(?:[0-9][\\s\\-]*){6}" title="${esc(L("shared.signIn.codeShape"))}" maxlength="20" required autofocus${wrong(page)}></div>`;
  const resend = form(
    "resend",
    page.lang,
    `<button class="link" type="submit">${esc(L("shared.signIn.resend"))}</button>`
  );
  const wait = `<span>${esc(L("shared.signIn.resendSoon"))}</span>`;
  return `${form("code", page.lang, field + go(L("shared.signIn.enter")), "main")}<div class="more"><div class="again" style="--wait:${Math.max(0, Math.ceil(resendIn))}s">${wait}${resend}</div>${change(page, L("shared.signIn.changeEmail"))}</div>`;
}

// What someone new says of themselves, filled in with what they typed or what the
// invite says, on the company account's page too.
export function newcomerFields(
  page: Checked,
  { about, info, name }: { about?: string; info: InviteInfo; name?: string }
): string {
  return [
    `<div class="field"><label for="name">${esc(L("shared.invite.yourName"))}</label><input id="name" name="name" autocomplete="name" maxlength="60" required autofocus value="${esc(name ?? info.name ?? "")}"${wrong(page)}></div>`,
    `<div class="field"><label for="about">${esc(L("shared.invite.whatYouDo"))} <span>${esc(L("shared.invite.aboutHintOptional"))}</span></label><input id="about" name="about" maxlength="200" value="${esc(about ?? info.about ?? "")}"></div>`,
  ].join("");
}

// Who invited them, when it is known, and what they join as.
export function invitedText(info: InviteInfo, product: string): string {
  const { by = "" } = info;
  const invited =
    by === ""
      ? L("shared.invite.youWereInvited", { product })
      : L("shared.invite.byInvitedYou", { by });
  return `${invited}. ${roleLine(info, product)}`;
}

function joinStep(
  page: SignInPage,
  step: Extract<SignInStep, { step: "join" }>
): string {
  const { changed, shown = "" } = step;
  const answer = [
    hidden("shown", shown),
    changed === true ? hidden("changed", "yes") : "",
    newcomerFields(page, step),
    go(L("shared.invite.joinTheTeam")),
  ].join("");
  return `${form("join", page.lang, answer, "main")}<div class="more">${change(page, L("shared.signIn.changeEmail"))}</div>`;
}

interface Said {
  inner: string;
  text: string;
  title: string;
}

function joinSaid(
  page: SignInPage,
  step: Extract<SignInStep, { step: "join" }>
): Said {
  if (step.info.role === undefined) {
    return {
      inner: `<div class="more">${change(page, L("shared.signIn.changeEmail"))}</div>`,
      text: L("shared.invite.deadText"),
      title: L("shared.invite.deadTitle"),
    };
  }
  return {
    inner: joinStep(page, step),
    text: invitedText(step.info, page.brand.name),
    title: L("shared.signIn.joinTitle"),
  };
}

function said(page: SignInPage, step: SignInStep): Said {
  const product = page.brand.name;
  if (step.step === "join") {
    return joinSaid(page, step);
  }
  if (step.step === "code") {
    return {
      inner: codeStep(page, step.resendIn),
      text: L("shared.signIn.codeText", { email: step.email }),
      title: L("shared.signIn.codeTitle"),
    };
  }
  const asks = step.step === "email";
  return {
    inner:
      (asks ? emailStep(page, step.email ?? "") : "") +
      companyLink(page, !asks),
    text: asks
      ? L("shared.signIn.emailText")
      : L("shared.signIn.noEmail", { product }),
    title: L("shared.signIn.title", { product }),
  };
}

// It stays while they put something else right, or they would forget to look.
const changedNote = (step: SignInStep): string =>
  step.step === "join" && step.changed === true && step.info.role !== undefined
    ? `<p class="note" role="alert">${esc(L("shared.invite.changed"))}</p>`
    : "";

const languages = (picked: Lang): string =>
  LANGS.map((l) =>
    l === picked
      ? `<strong aria-current="true">${esc(langName(l))}</strong>`
      : `<a href="./?lang=${esc(l)}" hreflang="${esc(tagOf(l))}" lang="${esc(tagOf(l))}">${esc(langName(l))}</a>`
  ).join("");

// The card every page of signing in is, the company account's too
// (company-sign-in-page.ts). `inner` and `foot` are HTML; the rest is text.
export function signInCard(o: {
  brand: PageBrand;
  foot?: string;
  inner: string;
  lang: Lang;
  tab: string;
  text: string;
  title: string;
}): string {
  return [
    `<!doctype html><html lang="${esc(tagOf(o.lang))}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="color-scheme" content="light dark">`,
    `<title>${esc(o.tab)}</title><style>${STYLE}</style>${pageHead(o.brand)}`,
    `<div class="wrap"><main>${pageMark(o.brand)}<h1>${esc(o.title)}</h1><p>${esc(o.text)}</p>${o.inner}</main>`,
    `${o.foot ?? ""}</div></html>`,
  ].join("");
}

// The caller renders it inside inLang(page.lang).
export function signInPage(page: SignInPage, step: SignInStep): string {
  const { inner, text, title } = said(page, step);
  const removed =
    page.removed === true
      ? `<p class="note" role="status">${esc(L("shared.signIn.removed"))}</p>`
      : "";
  const { brand, lang } = page;
  return signInCard({
    brand,
    foot: `<nav class="langs" aria-label="${esc(L("server.people.language"))}">${languages(lang)}</nav>`,
    inner: removed + changedNote(step) + wrongNote(page) + inner,
    lang,
    tab:
      step.step === "email" || step.step === "no-email"
        ? title
        : `${title} · ${brand.name}`,
    text,
    title,
  });
}
