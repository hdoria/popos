// What someone reads on their way through the company's sign-in (docs/adr/0014)
// when it doesn't end in the app: the same card as the sign-in page's, without
// script. Nothing here says whether an account exists or is suspended.
import { L } from "../shared/lang";
import type { Lang } from "../shared/lang";
import type { PageBrand } from "./brand";
import { esc } from "./people";
import { signInCard } from "./sign-in-page";

export type CompanyAnswer =
  | { account?: string; person: string; proof: string; said: "confirm" }
  | { account?: string; said: "linked" }
  | {
      said:
        | "again"
        | "denied"
        | "elsewhere"
        | "later"
        | "limited"
        | "off"
        | "setup"
        | "stranger"
        | "taken";
    };

type Said = CompanyAnswer["said"];

export const STATUS: Record<Said, number> = {
  again: 410,
  confirm: 200,
  denied: 403,
  elsewhere: 403,
  later: 503,
  limited: 429,
  linked: 200,
  off: 404,
  setup: 502,
  stranger: 403,
  taken: 409,
};

const TITLES: Record<Said, () => string> = {
  again: () => L("server.companySignIn.againTitle"),
  confirm: () => L("server.companySignIn.confirmTitle"),
  denied: () => L("server.companySignIn.deniedTitle"),
  elsewhere: () => L("server.companySignIn.elsewhereTitle"),
  later: () => L("server.companySignIn.laterTitle"),
  limited: () => L("server.companySignIn.limitedTitle"),
  linked: () => L("server.companySignIn.linkedTitle"),
  off: () => L("server.companySignIn.offTitle"),
  setup: () => L("server.companySignIn.setupTitle"),
  stranger: () => L("server.companySignIn.strangerTitle"),
  taken: () => L("server.companySignIn.takenTitle"),
};

const REFUSALS = {
  again: () => L("server.companySignIn.again"),
  denied: () => L("server.companySignIn.denied"),
  elsewhere: () => L("server.companySignIn.elsewhere"),
  later: () => L("server.companySignIn.later"),
  limited: () => L("server.companySignIn.limited"),
  off: () => L("server.companySignIn.off"),
  setup: () => L("server.companySignIn.setup"),
  stranger: () => L("server.companySignIn.stranger"),
  taken: () => L("server.companySignIn.taken"),
};

function textOf(answer: CompanyAnswer): string {
  if (answer.said === "confirm") {
    const { account, person } = answer;
    return account === undefined
      ? L("server.companySignIn.confirmUnnamed", { person })
      : L("server.companySignIn.confirm", { account, person });
  }
  if (answer.said === "linked") {
    return answer.account === undefined
      ? L("server.companySignIn.linkedUnnamed")
      : L("server.companySignIn.linked", { account: answer.account });
  }
  return REFUSALS[answer.said]();
}

const hidden = (name: string, value: string): string =>
  `<input type="hidden" name="${name}" value="${esc(value)}">`;

// Which account came back is shown before it counts: whoever is signed in at
// the provider on this browser may not be who is signed in here.
const yes = (lang: Lang, proof: string): string =>
  `<form class="main" method="post" action="./link">${hidden("lang", lang)}${hidden("proof", proof)}<button class="go" type="submit">${esc(L("server.companySignIn.link"))}</button></form>`;

// `home`: the way to the app from this page's address. The caller renders it
// inside inLang(lang).
export function companyPage(
  o: { brand: PageBrand; home: string; lang: Lang },
  answer: CompanyAnswer
): string {
  const title = TITLES[answer.said]();
  const leave =
    answer.said === "confirm"
      ? L("server.companySignIn.notNow")
      : L("server.connectors.back", { app: o.brand.name });
  return signInCard({
    brand: o.brand,
    inner: `${answer.said === "confirm" ? yes(o.lang, answer.proof) : ""}<div class="more"><a class="link" href="${esc(o.home)}">${esc(leave)}</a></div>`,
    lang: o.lang,
    tab: `${title} · ${o.brand.name}`,
    text: textOf(answer),
    title,
  });
}
