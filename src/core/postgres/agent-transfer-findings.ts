// What someone should look at before an agents file leaves here: the text an
// agent is told and a skill's recipe are written by people, and may say what is
// nobody else's business. It warns and changes nothing: only a person can tell.
import { AGENT_FILE_FINDINGS } from "../../shared/agent-transfer";
import type { AgentFileFinding } from "../../shared/agent-transfer";
import { MASK, maskSecrets } from "../step-text";

const MOST = 50;
const SHOWN = 80;
const DIGITS = 9;

// Each starts where a word does and repeats a bounded number of times, so a
// long text can't hold the server.
const EMAIL = /(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}/gu;
const LINK =
  /\bhttps?:\/\/[^\s<>"')\]]{1,500}|(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?!\w|\.\d)/giu;
const NUMBER = /(?<![\w.])\+?\(?\d[\d ()./-]{7,24}\d(?!\w)/gu;
// The addresses that post to a chat for whoever holds them: after the host, all of
// it is the key.
const HOOK =
  /(?<head>\bhttps?:\/\/(?:hooks\.slack(?:-gov)?\.com\/|(?:\w{1,20}\.)?discord(?:app)?\.com\/api\/(?:v\d{1,3}\/)?webhooks\/|[\w-]{1,63}\.webhook\.office\.com\/))[^\s<>"')\]]+/giu;
// "Senha:", "SENHA_DO_BANCO=" and "Senha do banco (loja 2):". What follows is the
// password, unless the sign is an address's or an hour's. maskSecrets takes one
// word of it, and knows only the English names. \b would miss a word that starts
// with ş. In an address, ?token= ends with the address.
const HEAD = String.raw`(?<![\p{L}\p{N}])(?:senha|chave|segredo|contraseña|clave|ş[iİ]fre|parola|(?<![?&])(?:password|passwd|passphrase|pwd|token|api[ _-]?key))(?:s[iı]?|l[ae]r[iı]?)?(?![\p{L}\p{N}])(?:[^\n:=.;!?]|\.(?=\S)){0,40}(?:=|:(?!\/\/|(?<=\d:)\d))\s*(?:(?:\*\*|__)\s*)?`;
const ALONE = new RegExp(`${HEAD}$`, "iu");
// The end of "**Senha:**" is not a password.
const BOLD = /(?:(?:\*\*|__)\s*)?$/u;
const START = String.raw`(?!(?:\*\*|__)\s*$)\S`;
const PASSWORD = new RegExp(`(?<head>${HEAD})${START}.*`, "giu");
// Up to where its sentence ends: only to look for the rest in what comes after.
const SENTENCE = String.raw`${START}.*?(?=[.;!?]\s|$)`;
const PASSWORD_SENTENCE = new RegExp(`(?<head>${HEAD})${SENTENCE}`, "giu");
const FIRST_SENTENCE = new RegExp(SENTENCE, "u");
const ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

const clip = (text: string): string =>
  text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text;

const matches = (text: string, pattern: RegExp): string[] =>
  Array.from(text.matchAll(pattern), ([found]) => found.trim());

// The lines that hold a password or a key, all of it masked, and the text to look
// for the rest in: a password may hold what looks like a number or a name.
const masked = (text: string): { rest: string; secrets: string[] } => {
  const secrets: string[] = [];
  // The line that announced a password and ended there: it is on the next one.
  let head = "";
  const rest = text.split("\n").map((line) => {
    const end = line.search(BOLD);
    const safe =
      `${maskSecrets(line.slice(0, end))}${line.slice(end)}`.replaceAll(
        HOOK,
        `$<head>${MASK}`
      );
    const shown = safe.replaceAll(PASSWORD, `$<head>${MASK}`);
    const alone = ALONE.test(shown);
    const empty = shown.trim() === "";
    const below = head !== "" && !empty && !alone && shown === safe;
    if (below) {
      secrets.push(`${head} ${MASK}`);
    } else if (shown !== line) {
      secrets.push(shown.trim());
    }
    if (!empty) {
      head = alone ? shown.trim() : "";
    }
    return below
      ? safe.replace(FIRST_SENTENCE, MASK)
      : safe.replaceAll(PASSWORD_SENTENCE, `$<head>${MASK}`);
  });
  return { rest: rest.join("\n"), secrets };
};

const numbers = (text: string): string[] =>
  matches(text, NUMBER).filter(
    (found) =>
      found.replaceAll(/\D/gu, "").length >= DIGITS && !ADDRESS.test(found)
  );

const escaped = (text: string): string =>
  text.replaceAll(/[$()*+./?[\\\]^{|}]/gu, String.raw`\$&`);

const either = (names: string[], flags: string): RegExp[] =>
  names.length === 0
    ? []
    : [
        new RegExp(
          String.raw`(?<![\p{L}\p{N}])(?:${names.map(escaped).join("|")})(?![\p{L}\p{N}])`,
          flags
        ),
      ];

// Someone's whole name in any case, or their first name written as a name.
const namesOf = (people: readonly string[]): RegExp[] => {
  const firsts = people.flatMap((name) => {
    const [first = ""] = name.split(" ");
    return first.length > 2 ? [first] : [];
  });
  return [
    ...either(
      people.filter((name) => name.length > 2),
      "giu"
    ),
    ...either(firsts, "gu"),
  ];
};

// `texts`: what is written, by the name of whose it is. `people`: the names of
// those here. The most serious come first.
export function findingsIn(
  texts: readonly { text: string; where: string }[],
  people: readonly string[]
): AgentFileFinding[] {
  const names = namesOf(people);
  const found = texts.flatMap(({ text, where }) => {
    const { rest, secrets } = masked(text);
    const kinds = {
      email: matches(rest, EMAIL),
      link: matches(rest, LINK),
      number: numbers(rest),
      person: names.flatMap((pattern) => matches(rest, pattern)),
      secret: secrets,
    };
    return AGENT_FILE_FINDINGS.flatMap((kind) =>
      [...new Set(kinds[kind].map(clip))].map((shown) => ({
        kind,
        text: shown,
        where,
      }))
    );
  });
  return found
    .toSorted(
      (a, b) =>
        AGENT_FILE_FINDINGS.indexOf(a.kind) -
        AGENT_FILE_FINDINGS.indexOf(b.kind)
    )
    .slice(0, MOST);
}
