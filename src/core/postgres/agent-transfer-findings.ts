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
  /(?<head>(?<![\w.-])(?:https?:\/\/)?(?:hooks\.slack(?:-gov)?\.com\/|(?:\w{1,20}\.)?discord(?:app)?\.com\/api\/(?:v\d{1,3}\/)?webhooks\/|[\w-]{1,63}\.webhook\.office\.com\/))[^\s<>"')\]]+/giu;

// The words that a password goes by. maskSecrets masks one word of what follows, and
// knows only the English names.
const ENDS = String.raw`(?:s[iı]?|l[ae]r[iı]?|[mn][iı]z)?(?![\p{L}\p{N}])`;
// Not "palavras-chave" nor "puntos clave", which open a list of anything.
const LISTS = String.raw`(?:palabra|palavra|punto|ponto|idea|ideia|frase|dato|dado|tema|aspecto|concepto|conceito|elemento|pregunta|pergunta)s?`;
const KEY = String.raw`(?<!\p{L}-|${LISTS} )(?:chave|clave)`;
// In an address, ?token= ends with the address.
const OUTSIDE = String.raw`(?<![?&][\w.-]{0,40})`;
const NAME = String.raw`(?<![\p{L}\p{N}])(?:senha|segredo|contrase[ñn]a|ş[iİ]fre|parola|${KEY}|${OUTSIDE}(?:password|passwd|passphrase|pwd))${ENDS}`;
// These name other things too, as in "token budget".
const TOKEN = String.raw`(?<![\p{L}\p{N}])${OUTSIDE}(?:token|secret|credential|api[ _-]?key)${ENDS}`;
// What it opens, which the warning shows: "do banco (loja 2)", "_DO_BANCO". Only
// plain names, since a sentence may say the password before the sign.
const VERB = String.raw`(?:é|eh|era|foi|são|está|fica|será|es|son|is|are|was)(?!\p{L})`;
const JOIN = String.raw`(?:e|y|and|ve|com|con|with|no|na|nos|nas|em|en|on|in|at)(?!\p{L})`;
const WORD = String.raw`(?:(?!${VERB}|${JOIN})[\p{L}\p{M}'’]{1,20}|\d{1,2}(?![\p{L}\p{N}]))`;
// The next name, or the next part of an address: "app.example.com".
const NEXT = String.raw`(?:[ _/-]{1,3}${WORD}|\.(?:\p{L}{1,20}|\d{1,2})(?![\p{L}\p{N}]))`;
const OPENS = String.raw`(?:(?=_| (?:d[aeo]s?|del|of|for|para|pra) )${NEXT}{1,10}(?: ?\(${WORD}${NEXT}{0,4}\))?)?`;
// An address's sign and an hour's say nothing.
const SIGN = String.raw`["'”’*_\x60\]]{0,3}\s*(?:=|:(?!\/\/|(?<=\d:)\d))\s*(?:[*_\x60]{1,3}(?=\s|$)\s*)?`;
// `head` is shown as it is. After `word` there may be anything, the password too
// ("the password is blue, network: shop"), so only the word is shown.
const HEAD = String.raw`(?:(?<head>(?:${NAME}|${TOKEN})${OPENS}(?: ${VERB})?${SIGN})|(?<word>${NAME})(?:[^\n:=.;!?]|\.(?=\S)){1,60}${SIGN})`;
// The end of "**Senha:**" is not a password.
const CLOSING = /(?:[*_`]{1,3}\s*)?$/u;
const START = String.raw`(?![*_\x60]{1,3}\s*$)\S`;
const PASSWORD = new RegExp(`${HEAD}${START}.*`, "giu");
// Up to where its sentence ends, and its first word: only to look for the rest in
// what comes after. A link is nobody's password.
const SENTENCE = String.raw`${START}.*?(?=[.;]\s|$)`;
const PASSWORD_SENTENCE = new RegExp(`${HEAD}${SENTENCE}`, "giu");
const FIRST_WORD = String.raw`(?!https?:\/\/)${START}\S*`;
const PASSWORD_WORD = new RegExp(`${HEAD}(?<first>${FIRST_WORD})`, "giu");
// A line that only announces a password, in a list or a title too: it is on the
// next one that says something.
const ALONE = new RegExp(
  String.raw`^(?<lead>[\s>#*+_\x60\d.)-]{0,12}(?:[\p{L}\p{N}:,]{1,30}[ /_-]{1,3}){0,3})${HEAD}$`,
  "iu"
);
const BELOW_SENTENCE = new RegExp(SENTENCE, "u");
const BELOW_WORD = new RegExp(String.raw`^\s*${FIRST_WORD}`, "iu");
// A fence or a rule, of a line without the spaces around it.
const NOTHING = /^(?:[`~]{3,}\s*\w*|[*_=-]+)$/u;
const MARK = /^\s*(?:[*+>-]|\d{1,3}[.)])\s+/u;
const LINE = /\r\n?|[\n\u2028\u2029]/u;
const ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

const clip = (text: string): string =>
  text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text;

const matches = (text: string, pattern: RegExp): string[] =>
  Array.from(text.matchAll(pattern), ([found]) => found.trim());

// What is shown of the line that announces a password.
const announced = (found: RegExpExecArray): string =>
  found.groups?.head ?? `${found.groups?.word ?? ""} `;

const swap = (
  text: string,
  pattern: RegExp,
  by: (found: RegExpExecArray) => string
): string => {
  let at = 0;
  let out = "";
  for (const found of text.matchAll(pattern)) {
    out += `${text.slice(at, found.index)}${by(found)}${MASK}`;
    at = found.index + found[0].length;
  }
  return out + text.slice(at);
};

interface Masked {
  secrets: string[];
  said: string;
  sure: string;
}

// `secrets`: the lines that hold a password or a key, all of it masked. In a
// sentence, what follows "password:" may be anything, so the rest is looked for in
// two texts: an address where only its first word is masked (`said`), and a number
// or a name, which a password may look like, where all of it is (`sure`).
const masked = (text: string): Masked => {
  const secrets: string[] = [];
  const said: string[] = [];
  const sure: string[] = [];
  // The line that announced a password and ended there.
  let head = "";
  for (const line of text.split(LINE)) {
    if (line.trim() === "") {
      continue;
    }
    const end = line.search(CLOSING);
    const safe =
      `${maskSecrets(line.slice(0, end))}${line.slice(end)}`.replaceAll(
        HOOK,
        `$<head>${MASK}`
      );
    const shown = swap(safe, PASSWORD, announced);
    const alone = ALONE.exec(shown);
    const nothing = NOTHING.test(shown.trim());
    if (head !== "" && !nothing && !alone && shown === safe) {
      const mark = MARK.exec(safe)?.[0] ?? "";
      const below = safe.slice(mark.length);
      secrets.push(`${head} ${MASK}`);
      said.push(below.replace(BELOW_WORD, MASK));
      sure.push(below.replace(BELOW_SENTENCE, MASK));
    } else {
      if (shown !== line) {
        secrets.push(shown.trim());
      }
      said.push(
        swap(safe, PASSWORD_WORD, ({ 0: all, groups }) =>
          all.slice(0, all.length - (groups?.first?.length ?? 0))
        )
      );
      sure.push(swap(safe, PASSWORD_SENTENCE, announced));
    }
    if (!nothing) {
      head = alone
        ? `${alone.groups?.lead ?? ""}${announced(alone)}`.trim()
        : "";
    }
  }
  return { said: said.join("\n"), secrets, sure: sure.join("\n") };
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
    const { said, secrets, sure } = masked(text);
    const kinds = {
      email: matches(said, EMAIL),
      link: matches(said, LINK),
      number: numbers(sure),
      person: names.flatMap((pattern) => matches(sure, pattern)),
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
