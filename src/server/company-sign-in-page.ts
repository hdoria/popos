// What someone reads on their way through the company's sign-in (docs/adr/0014)
// when it doesn't end in the app: the same card as the sign-in page's, without
// script. Nothing here says whether an account exists or is suspended, or whom
// an invite is for.
import { L } from "../shared/lang";
import type { Lang } from "../shared/lang";
import type { InviteInfo } from "../shared/types";
import type { PageBrand } from "./brand";
import { esc, roleLine } from "./people";
import {
  invitedText,
  newcomerFields,
  signInCard,
  wrongNote,
} from "./sign-in-page";

export type CompanyAnswer =
  | { account?: string; person: string; proof: string; said: "confirm" }
  | { account?: string; said: "linked" }
  // Someone new, with the invite their account may accept. `about`, `name`: what
  // they typed, or what the provider calls them. `changed`: it isn't the invite
  // they said yes to.
  | {
      about?: string;
      account?: string;
      changed?: boolean;
      error?: string;
      info: InviteInfo;
      name?: string;
      proof: string;
      said: "join";
    }
  | {
      said:
        | "again"
        | "denied"
        | "elsewhere"
        | "gone"
        | "later"
        | "limited"
        | "off"
        | "setup"
        | "stranger"
        | "taken"
        | "uninvited";
    };

type Said = CompanyAnswer["said"];

export const STATUS: Record<Said, number> = {
  again: 410,
  confirm: 200,
  denied: 403,
  elsewhere: 403,
  gone: 410,
  join: 200,
  later: 503,
  limited: 429,
  linked: 200,
  off: 404,
  setup: 502,
  stranger: 403,
  taken: 409,
  uninvited: 403,
};

const TITLES: Record<Said, () => string> = {
  again: () => L("server.companySignIn.againTitle"),
  confirm: () => L("server.companySignIn.confirmTitle"),
  denied: () => L("server.companySignIn.deniedTitle"),
  elsewhere: () => L("server.companySignIn.elsewhereTitle"),
  gone: () => L("shared.invite.deadTitle"),
  join: () => L("shared.signIn.joinTitle"),
  later: () => L("server.companySignIn.laterTitle"),
  limited: () => L("server.companySignIn.limitedTitle"),
  linked: () => L("server.companySignIn.linkedTitle"),
  off: () => L("server.companySignIn.offTitle"),
  setup: () => L("server.companySignIn.setupTitle"),
  stranger: () => L("server.companySignIn.strangerTitle"),
  taken: () => L("server.companySignIn.takenTitle"),
  uninvited: () => L("server.companySignIn.uninvitedTitle"),
};

const REFUSALS = {
  again: () => L("server.companySignIn.again"),
  denied: () => L("server.companySignIn.denied"),
  elsewhere: () => L("server.companySignIn.elsewhere"),
  gone: () => L("shared.invite.deadText"),
  later: () => L("server.companySignIn.later"),
  limited: () => L("server.companySignIn.limited"),
  off: () => L("server.companySignIn.off"),
  setup: () => L("server.companySignIn.setup"),
  stranger: () => L("server.companySignIn.stranger"),
  taken: () => L("server.companySignIn.taken"),
  uninvited: () => L("server.companySignIn.uninvited"),
};

type Joining = Extract<CompanyAnswer, { said: "join" }>;

function textOf(answer: CompanyAnswer, product: string): string {
  if (answer.said === "join") {
    return invitedText(answer.info, product);
  }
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

// Someone new sees which account will open theirs from now on, before it does.
function join(lang: Lang, answer: Joining, product: string): string {
  const { account, changed, info, proof } = answer;
  const whose =
    account === undefined
      ? L("server.companySignIn.joinUnnamed")
      : L("server.companySignIn.join", { account });
  const other =
    changed === true
      ? `<p class="note" role="alert">${esc(L("server.companySignIn.changed"))} ${esc(roleLine(info, product))}</p>`
      : "";
  return `<p>${esc(whose)}</p>${other}${wrongNote(answer)}<form class="main" method="post" action="./join">${hidden("lang", lang)}${hidden("proof", proof)}${newcomerFields(answer, answer)}<button class="go" type="submit">${esc(L("shared.invite.joinTheTeam"))}</button></form>`;
}

function formOf(lang: Lang, answer: CompanyAnswer, product: string): string {
  if (answer.said === "confirm") {
    return yes(lang, answer.proof);
  }
  return answer.said === "join" ? join(lang, answer, product) : "";
}

// `home`: the way to the app from this page's address. The caller renders it
// inside inLang(lang).
export function companyPage(
  o: { brand: PageBrand; home: string; lang: Lang },
  answer: CompanyAnswer
): string {
  const title = TITLES[answer.said]();
  const form = formOf(o.lang, answer, o.brand.name);
  const leave =
    form === ""
      ? L("server.connectors.back", { app: o.brand.name })
      : L("server.companySignIn.notNow");
  return signInCard({
    brand: o.brand,
    inner: `${form}<div class="more"><a class="link" href="${esc(o.home)}">${esc(leave)}</a></div>`,
    lang: o.lang,
    tab: `${title} · ${o.brand.name}`,
    text: textOf(answer, o.brand.name),
    title,
  });
}
