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
// maskSecrets knows the English words. \b would miss a word that starts with ş.
const PASSWORD =
  /(?<head>(?<![\p{L}\p{N}])(?:senha|chave|segredo|contraseña|clave|ş[iİ]fre|parola)\s*[:=]\s*)\S+/giu;
const ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

const clip = (text: string): string =>
  text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text;

const matches = (text: string, pattern: RegExp): string[] =>
  Array.from(text.matchAll(pattern), ([found]) => found.trim());

const masked = (line: string): string =>
  maskSecrets(line).replaceAll(PASSWORD, `$<head>${MASK}`);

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
    const lines = text.split("\n");
    const safe = lines.map(masked);
    // An address or a number may hold the key: they are looked for without it.
    const rest = safe.join("\n");
    const kinds = {
      email: matches(rest, EMAIL),
      link: matches(rest, LINK),
      number: numbers(rest),
      person: names.flatMap((pattern) => matches(rest, pattern)),
      secret: safe.flatMap((line, i) =>
        line === lines[i] ? [] : [line.trim()]
      ),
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
