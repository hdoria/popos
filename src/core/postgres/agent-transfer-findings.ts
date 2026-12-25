// What someone should look at before an agents file leaves here: the text an
// agent is told and a skill's recipe are written by people, and may say what is
// nobody else's business. It warns and changes nothing: only a person can tell.
import {
  AGENT_FILE_FINDINGS,
  AGENT_FILE_FINDINGS_MOST,
} from "../../shared/agent-transfer";
import type { AgentFileFinding } from "../../shared/agent-transfer";
import { MASK, maskSecrets } from "../step-text";

const MOST = AGENT_FILE_FINDINGS_MOST;
// Of what may be no password at all, in all of the texts, how many come before the
// rest.
const DOUBTED = 10;
const SHOWN = 80;
const DIGITS = 9;

// Each starts where a word does and repeats a bounded number of times, so a
// long text can't hold the server.
const EMAIL = /(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}/gu;
const LINK =
  /\bhttps?:\/\/[^\s<>"')\]]{1,500}|(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?!\w|\.\d)/giu;
const NUMBER = /(?<![\w.])\+?\(?\d[\d ()./-]{7,24}\d(?!\w)/gu;
// The addresses that post to a chat or start an automation for whoever holds them:
// after what `head` shows, all of it is the key.
const PORT = String.raw`(?::\d{1,5})?\/`;
const HOOKS = [
  String.raw`hooks\.slack(?:-gov)?\.com${PORT}`,
  String.raw`hooks\.zapier\.com${PORT}`,
  String.raw`hook\.(?:[\w-]{1,20}\.)?(?:make(?:\.celonis)?|integromat)\.com${PORT}`,
  String.raw`(?:\w{1,20}\.)?discord(?:app)?\.com${PORT}api\/(?:v\d{1,3}\/)?webhooks\/`,
  String.raw`[\w-]{1,63}\.webhook\.office\.com${PORT}`,
  String.raw`outlook\.office(?:365)?\.com${PORT}webhook\w{0,3}\/`,
  String.raw`chat\.googleapis\.com${PORT}v1\/spaces\/`,
  String.raw`api\.telegram\.org${PORT}(?:file\/)?bot`,
].join("|");
const HOOK = new RegExp(
  String.raw`(?<head>(?<![\w.-])(?:https?:\/\/)?(?:${HOOKS}))[^\s<>"')\]]+`,
  "giu"
);
// What signs an address, so that it opens for anyone: Power Automate's, a file's.
const SIGNED =
  /(?<head>[?&;](?:(?:x-(?:amz|goog)-)?sig(?:nature)?|pass|pin)=)[^\s&<>"')\]]+/giu;
// A password in an address may have an "@" too, and maskSecrets stops at the first.
// Not the one of an email further along: "?cc=ana@example.com".
const REST = new RegExp(
  String.raw`(?<head>:\/\/[^\s/:@]{0,64}:${MASK}@)(?:(?:(?!\?[\w.-]{1,64}=)[^\s/@,;]){1,200}@)+`,
  "gu"
);

// The words that a password goes by. maskSecrets masks one word of what follows, and
// knows only the English names.
const ENDS = String.raw`(?:s[iı]?|l[ae]r[iı]?|[mn][iı]z)?\d{0,3}(?![\p{L}\p{N}])`;
// Not "palavras-chave" nor "puntos clave", which open a list of anything.
const LISTS = String.raw`(?:palabra|palavra|punto|ponto|idea|ideia|frase|dato|dado|tema|aspecto|concepto|conceito|elemento|pregunta|pergunta)s?`;
const KEY = String.raw`(?<!\p{L}-|${LISTS} )(?:chave|clave)`;
// In an address, ?token= ends with the address.
const OUTSIDE = String.raw`(?<![?&][\w.-]{0,40})`;
const PLAIN = String.raw`senha|segredo|contrase[ñn]a|ş[iİ]fre|parola|palavra[ -]passe`;
const ENGLISH = String.raw`${OUTSIDE}\p{L}{0,20}(?:password|passwd|passphrase|pwd)`;
const NAME = String.raw`(?<![\p{L}\p{N}])(?:${PLAIN}|${KEY}|${ENGLISH})${ENDS}`;
// These name other things too, as in "token budget".
const TOKEN = String.raw`(?<![\p{L}\p{N}])${OUTSIDE}(?:token|\p{L}{0,20}secret|credential|credencia(?:l|is|les)|authorization(?!_)|api[ _-]?key)${ENDS}`;
// A label with no sign after it, or one that means other things ("pass", "PIN"),
// counts only when what follows looks like a password. "Chave" and "token" head
// lists of anything, so there it has to look like a code.
const SURE = String.raw`(?<![\p{L}\p{N}])(?:(?:${PLAIN}|${ENGLISH})${ENDS}|(?<!\p{L}-)${OUTSIDE}(?:pass|pin)(?![\p{L}\p{N}_]))`;
const NAMES = String.raw`(?:${SURE}|${KEY}${ENDS}|${TOKEN})`;
// What it opens, which the warning shows: "do banco (loja 2)", "_DO_BANCO". Only
// plain names, since a sentence may say the password before the sign, or before the
// next label.
const VERB = String.raw`(?:é|eh|era|foi|são|está|fica|será|es|son|is|are|was)(?!\p{L})`;
const JOIN = String.raw`(?:e|y|and|ve|com|con|with|no|na|nos|nas|em|en|on|in|at)(?![\p{L}-])`;
// The plain start of a label, which is quick to rule out.
const OTHER = String.raw`(?:senhas?|segredo|contrase|ş[iİ]fre|parola|chave|clave|pass(?:word|wd|phrase|e)?(?!\p{L})|pwd|pin(?!\p{L})|token|secret|creden|authoriz|api[ _-]?key)`;
const WORD = String.raw`(?:(?!${VERB}|${JOIN}|${OTHER})[\p{L}\p{M}'’]{1,20}|\d{1,2}(?![\p{L}\p{N}]))`;
// The next name, or the next part of an address: "app.example.com".
const NEXT = String.raw`(?:[ _/-]{1,3}${WORD}|\.(?:\p{L}{1,20}|\d{1,2})(?![\p{L}\p{N}]))`;
const BRACKETS = String.raw`(?: ?\(${WORD}${NEXT}{0,4}\))?`;
const OPENS = String.raw`(?:(?=_| (?:d[aeo]s?|del|of|for|para|pra) )${NEXT}{1,10}${BRACKETS})?`;
// An address's sign and an hour's say nothing.
const SIGN = String.raw`["'”’*_\x60\]]{0,3}\s*(?:=|:(?!\/\/|(?<=(?<!\p{L})\d:)\d))\s*(?:[*_\x60]{1,3}(?=\s|$)\s*)?`;
// `head` is shown as it is. After `word` there may be anything, the password too
// ("the password is blue, network: shop"), so only the word is shown.
const HEAD = String.raw`(?<head>(?:${NAME}|${TOKEN})${OPENS}(?: ${VERB})?${SIGN})`;
const NEAR = String.raw`(?<near>${NAME}) ?\((?!${JOIN})[^()\n]{1,40}\)${SIGN}`;
const AFAR = String.raw`(?<word>${NAME})(?:[^\n:=.;!?]|\.(?=\S)){1,60}${SIGN}`;
// Up to three signs on their own, as in "Senha: 👉 https://…". Code has the ones
// that aren't here.
const SIGNS = String.raw`(?:[^\s\p{L}\p{N}•"'*_\x60.(){}=;]{1,8}\s{1,3}){0,3}`;
// Neither those nor the end of "**Senha:**" is a password. maskSecrets passes over a
// blank, so each waits as one.
const BLANK = "\u2001";
// Nor is the label after an empty one, as in "Token: | Password: tucano". The sign of
// the empty one waits as something that is no sign.
const NO_SIGN = "\uFFFE";
const START = String.raw`(?![*_\x60]{1,3}\s*$)\S`;
const PASSWORD = new RegExp(`(?:${HEAD}|${AFAR})${START}`, "iu");
// Up to where its sentence ends, and its first word: only to look for the rest in
// what comes after.
const SENTENCE = String.raw`${START}.*?(?=[.;]\s|$)`;
const PASSWORD_SENTENCE = new RegExp(`(?:${HEAD}|${AFAR})${SENTENCE}`, "giu");
// A line that only announces a password, in a list or a title too: it is on the
// next one that says something.
const ALONE = new RegExp(
  String.raw`^(?<lead>[\s>#*+_\x60\d.)-]{0,12}(?:[\p{L}\p{N}:,]{1,30}[ /_-]{1,3}){0,3})(?:${HEAD}|${NEAR}|${AFAR})$`,
  "iu"
);
const WHOLE_SENTENCE = new RegExp(SENTENCE, "uy");
const ADDRESSED = /^https?:\/\//iu;

const LABEL = String.raw`[*_\x60]{0,3}(?<lead>(?:[\p{L}\p{N}-]{1,20}[ _]){0,3})(?:(?<sure>${SURE})|${KEY}${ENDS}|${TOKEN})${OPENS}[*_\x60]{0,3}`;
const DASH = String.raw`[*_\x60]{0,3}\s{1,3}[\u2013\u2014-]\s{1,3}`;
// A link right after the label is the password. After a sentence, or further along
// the line, it is an address like any other. A label with nothing before the next one
// has no word: what follows is the other's.
const FIRST_WORD = String.raw`(?:(?=${SIGNS}[*_\x60]{0,3}(?<!\p{L})${NAMES}${OPENS}${SIGN})|${SIGNS}${START}(?:(?<=\[)[^\]\n]{1,80}\]\()?\S*)`;
const WAITING = new RegExp(
  String.raw`(?<=[:=])[*_\x60]{1,3}(?=\s|$)|(?<=[:=][*_\x60]{0,3}\s{1,3})(?=[^\s\p{L}\p{N}])${SIGNS}(?=\S)|[:=](?=[*_\x60]{0,3}\s{0,3}${SIGNS}[*_\x60]{0,3}(?<!\p{L})${NAMES}${OPENS}${SIGN})|${BLANK}|${NO_SIGN}`,
  "giu"
);
const NOT_LINK = String.raw`(?!${SIGNS}https?:\/\/)`;
const PASSWORD_WORD = new RegExp(
  `(?:${HEAD}|${NEAR}|${AFAR}${NOT_LINK})(?<first>${FIRST_WORD})`,
  "giu"
);
const WHOLE_WORD = new RegExp(FIRST_WORD, "iuy");
// Every label of a line, found to be a password's or not, and the sign after it. What
// it opens is shown only when a sign comes right after.
const NAMED = new RegExp(
  String.raw`(?<![\p{L}\p{N}])${NAMES}(?:${OPENS}${BRACKETS}(?: ${VERB})?(?<sign>${SIGN})|(?<says>\s{1,3}${VERB}\s{1,3}|${DASH})|\s{0,3})`,
  "giu"
);
// Nothing between a label and what is masked already, or the end.
const MASKED = new RegExp(
  String.raw`[\s"'\x60*_|<(]*(?:(?:bearer|basic|token)\s+)?["'\x60*_]{0,3}(?:${MASK}|$)`,
  "iuy"
);
const BESIDE = /^[\s"'`*_|<(]*$/u;
const LOOSE = new RegExp(
  String.raw`(?:(?<sure>${SURE})|${KEY}${ENDS}|${TOKEN})${OPENS}${BRACKETS}(?:(?<verb>\s{1,3}${VERB}\s{1,3})|${DASH}|${SIGN})(?=(?<value>${START}[^,;|(]{0,199}))`,
  "giu"
);
const TITLE = [
  String.raw`\s{0,3}#{1,6}\s{1,3}${LABEL}`,
  String.raw`\s{0,3}(?=[*_]{2})${LABEL}(?<=[*_]{2})`,
  String.raw`[\s>#*+\d.)-]{0,12}${LABEL}${SIGN}`,
].map((title) => new RegExp(String.raw`^${title}\s*$`, "iu"));
// A label alone on its line may be the item of a list: it announces a password only to
// a line that holds one.
const BARE = new RegExp(String.raw`^[\s>#*+\d.)-]{0,12}${LABEL}\s*$`, "iu");
// A line with a label of its own, right at its start, isn't what the one above
// announced.
const OWN = new RegExp(
  String.raw`^\s*(?:(?:[*+>-]|\d{1,3}[.)])\s+)?[*_\x60]{0,3}(?:(?:[ao]s?|the|la|el)\s)?${NAMES}${OPENS}(?:\s${VERB}|${DASH}|${SIGN})`,
  "iu"
);
const TAIL = new RegExp(
  String.raw`(?<![\p{L}\p{N}])${NAMES}${OPENS}(?: ?\([^()\n]{1,40}\))?(?: ${VERB})?(?:${SIGN}|[*_\x60\s]*)$`,
  "iu"
);
const CELL = new RegExp(String.raw`^\s*${LABEL}\s*$`, "iu");
// The same with more words after it: "Senha Wi-Fi", "Password (current):".
const WIDE = new RegExp(
  String.raw`^\s*${LABEL}(?:[ _/(-]{1,3}[\p{L}\p{M}\p{N}'’]{1,20}\)?){1,6}[*_\x60]{0,3}(?:${SIGN})?\s*$`,
  "iu"
);
const FAR = new RegExp(AFAR, "iu");
const BAR = /(?<!\\)\|/u;
const RULE = /^[\s|:-]+$/u;
const QUOTE = /^[\s>#*_\d.)-]{0,12}/u;
// A digit, a capital or a sign inside a word, or a word between quotes.
const CODE =
  /^(?!\d{1,2}\s\p{L})(?:["'`“‘«]\S|https?:\/\/|\S{0,99}(?:\d|\p{Ll}\p{Lu}|[@#$%&*+~^!?][\p{L}\p{N}]))/u;
const FEW = /^(?!#{1,6}\s)\S{2,64}(?:\s\S{1,64}){0,3}(?<![.:?])$/u;
// What a password is, and not which.
const SAYS =
  /^(?:a|an|the|your|its|same|see|ask|use|not?|yes|none|null|true|false|string|text|number|boolean|required|optional|hidden|secret|o|os|as|um|uma|seu|sua|mesma?|veja|peça|não|nao|sim|texto|obrigat[óo]ri[ao]|opcional|nenhuma?|el|la|su|una?|misma?|vea|pida|sí|ninguna?|zorunlu|yok|evet|hayır)(?![\p{L}\p{N}])/iu;

const ARTICLE = /^[*_`]{0,3}(?:(?:[ao]s?|the|la|el)(?:\s|$))?/iu;
// A fence or a rule, of a line without the spaces around it.
const NOTHING = /^(?:[`~]{3,}\s*\w*|[*_=-]+)$/u;
const MARK = /^\s*(?:[*+>-]|\d{1,3}[.)])\s+/u;
const LINE = /\r\n?|[\n\u2028\u2029]/u;
const ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
// Most lines have none of these, and nothing above reads them: a long text of short
// lines would hold the server.
const LABELED =
  /senha|segredo|contrase|ş[iİ]fre|parola|chave|clave|pass|pwd|token|secret|credenc|credent|auth|api[ _-]?key|(?<!\p{L})pin(?!\p{L})/iu;
const REACHED =
  /hook|office|discord|telegram|googleapis|(?:sig|signature|pass|pin)=|•@/iu;

const clip = (text: string): string =>
  text.length > SHOWN ? `${text.slice(0, SHOWN)}…` : text;

const matches = (text: string, pattern: RegExp): string[] =>
  Array.from(text.matchAll(pattern), ([found]) => found.trim());

const shortest = (texts: string[]): string | undefined =>
  texts.toSorted((a, b) => a.length - b.length)[0];

const unmarked = (text: string): string =>
  text.slice(MARK.exec(text)?.[0].length ?? 0).trim();

// What is shown of the line that announces a password.
const announced = (found: RegExpExecArray): string =>
  found.groups?.head ?? `${found.groups?.word ?? found.groups?.near ?? ""} `;

// As matchAll, which copies the pattern each time: a long text has very many lines.
// No pattern here finds an empty text.
function* foundIn(pattern: RegExp, text: string): Generator<RegExpExecArray> {
  let at = 0;
  for (;;) {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (!found) {
      return;
    }
    at = pattern.lastIndex;
    yield found;
  }
}

const swap = (
  text: string,
  pattern: RegExp,
  by: (found: RegExpExecArray) => string
): string => {
  let at = 0;
  let out = "";
  for (const found of foundIn(pattern, text)) {
    out += `${text.slice(at, found.index)}${by(found)}${MASK}`;
    at = found.index + found[0].length;
  }
  return out + text.slice(at);
};

// Masks what starts at each of `spots`, as far as `pattern` goes.
const cover = (text: string, spots: number[], pattern: RegExp): string => {
  let at = 0;
  let out = "";
  for (const spot of spots) {
    if (spot >= at) {
      pattern.lastIndex = spot;
      const [value = ""] = pattern.exec(text) ?? [];
      out += `${text.slice(at, spot)}${MASK}`;
      at = spot + value.length;
    }
  }
  return out + text.slice(at);
};

const looksGiven = (text: string, sure: boolean): boolean =>
  CODE.test(text) ||
  (sure && FEW.test(text) && !SAYS.test(text) && !LABELED.test(text));

// Whether a label names a password and nothing else, with no word before it.
const isSure = ({ groups }: RegExpExecArray): boolean =>
  groups?.sure !== undefined && (groups.lead ?? "") === "";

const hidden = (line: string): string => {
  const signs: string[] = [];
  const waiting = line.replaceAll(WAITING, (found) => {
    const as = /^[:=\uFFFE]$/u.test(found) ? NO_SIGN : BLANK;
    return found.replaceAll(/[\S\u2001]/gu, (sign) => {
      signs.push(sign);
      return as;
    });
  });
  const back = signs.values();
  const safe = maskSecrets(waiting).replaceAll(
    /[\u2001\uFFFE]/gu,
    () => back.next().value ?? ""
  );
  return REACHED.test(safe)
    ? safe
        .replaceAll(HOOK, `$<head>${MASK}`)
        .replaceAll(SIGNED, `$<head>${MASK}`)
        .replaceAll(REST, "$<head>")
    : safe;
};

const HELD = new RegExp(
  String.raw`(?<sign>[:=][*_\x60]{0,3}\s*)(?<signs>${SIGNS})(?:(?:bearer|basic|token)\s+)?["'\x60*_]{0,3}$`,
  "iu"
);

// Where maskSecrets hid a value after ":" or "=": it hides one word, and the value
// may go on. In an address, the value ends with the address.
const heldIn = (text: string): number[] => {
  const spots: number[] = [];
  let from = 0;
  let inside = false;
  for (
    let at = text.indexOf(MASK);
    at !== -1;
    at = text.indexOf(MASK, at + MASK.length)
  ) {
    const before = text.slice(from, at);
    const run = before.split(/[\s"'<>;]/u);
    inside =
      (inside && run.length === 1) || /:\/\/|\?[\w.-]/u.test(run.at(-1) ?? "");
    const held = inside ? null : HELD.exec(before);
    if (held) {
      const { sign = "", signs = "" } = held.groups ?? {};
      // The signs may be the password.
      spots.push(signs === "" ? at : from + held.index + sign.length);
    }
    from = at + MASK.length;
  }
  return spots;
};

// Where it starts, where its label does, and whether that label is sure.
interface Loose {
  from: number;
  spot: number;
  sure: boolean;
}

const looseIn = (text: string): Loose[] => {
  const spots: Loose[] = [];
  for (const found of foundIn(LOOSE, text)) {
    const { sure, value = "", verb } = found.groups ?? {};
    const first = QUOTE.exec(text)?.[0].length === found.index;
    const signed = /[:=]/u.test(found[0]);
    const known = sure !== undefined && verb === undefined && (first || signed);
    if ((known || !signed) && looksGiven(value.trim(), known)) {
      spots.push({
        from: found.index,
        spot: found.index + found[0].length,
        sure: sure !== undefined,
      });
    }
  }
  return spots;
};

// Where the cells that hold passwords are in a row, and whether the label of each is
// sure. Null: it has other words too, "Senha Wi-Fi", so its cells are only hidden in
// a row that holds a password anyway.
type Columns = ReadonlyMap<number, boolean | null>;

interface Table {
  // The row with every cell of a password hidden, even one that doesn't look like it.
  all: string;
  columns: Columns;
  row: string;
  sure: boolean;
}

const NO_COLUMNS: Columns = new Map();

// Under the title of a password a cell may still be a label, "Senha:", and the next
// one what it says: only what comes before that label is hidden here.
const hiddenCell = (cell: string): string => {
  const label = LABELED.test(cell)
    ? ([...foundIn(NAMED, cell)].find(
        ({ groups }) => groups?.sign !== undefined
      ) ?? FAR.exec(cell))
    : undefined;
  if (!label) {
    return ` ${MASK} `;
  }
  const before = cell.slice(0, label.index);
  return /[\p{L}\p{N}•]/u.test(unmarked(before).replace(ARTICLE, ""))
    ? ` ${MASK} ${cell.slice(label.index)}`
    : cell;
};

// In a table, a password is beside its label, or in the column under it.
const tableRow = (row: string, next: string, over: Columns): Table => {
  const plain = { all: row, columns: over, row, sure: false };
  if (!row.includes("|")) {
    return { ...plain, columns: NO_COLUMNS };
  }
  if (RULE.test(row)) {
    return plain;
  }
  const cells = row.split(BAR);
  const labels = new Map<number, boolean | null>();
  for (const [at, cell] of cells.entries()) {
    const labeled = LABELED.test(cell);
    const label = labeled ? CELL.exec(cell) : null;
    if (label) {
      labels.set(at, isSure(label));
    } else if (labeled && WIDE.test(cell)) {
      labels.set(at, null);
    }
  }
  if (next.includes("|") && next.includes("-") && RULE.test(next)) {
    return { ...plain, columns: labels };
  }
  // By cell: a row may have few, under a title with a great many.
  const all = [...cells];
  const hiding = [...cells];
  let known = false;
  for (const [at, cell] of cells.entries()) {
    const sure = [over.get(at), labels.get(at - 1)].filter(
      (label) => label !== undefined
    );
    if (sure.length > 0 && cell.trim() !== "") {
      const hide =
        sure.some((label) => label !== null) &&
        looksGiven(cell.trim(), sure.includes(true));
      if (hide) {
        hiding[at] = hiddenCell(cell);
        known ||= sure.includes(true);
      }
      if (hide || over.has(at) || typeof labels.get(at) !== "boolean") {
        all[at] = hiddenCell(cell);
      }
    }
  }
  return {
    all: all.join("|"),
    columns: over,
    row: hiding.join("|"),
    sure: known,
  };
};

// Whether a line says what a password is in so many words, with a sign or by the shape
// of a key; whether its label is a password's alone, as in a column or a sentence; or
// neither, since a "token" may be anything.
type Rank = 0 | 1 | 2;

const rankOf = (named: boolean, sure: boolean): Rank => {
  if (named) {
    return 0;
  }
  return sure ? 1 : 2;
};

// The line that announced a password and ended there: what follows it is one if it
// `looks` like one, where the label alone doesn't say so.
interface Announced {
  // What comes before its label, which may be the password of the line above, and all
  // from there on.
  after: string;
  before: string;
  // No sign after the label: the line may be the password itself, as in "senha123".
  bare: boolean;
  linked: boolean;
  looks: ((text: string, given: boolean) => boolean) | null;
  rank: Rank;
  text: string;
}

const titleOf = (line: string): RegExpExecArray | null => {
  for (const pattern of TITLE) {
    const title = pattern.exec(line);
    if (title) {
      return title;
    }
  }
  return null;
};

const SIGNED_END = /[:=]["'”’*_`\]\s]*$/u;

const announcedBy = (line: string): Announced | null => {
  const alone = ALONE.exec(line);
  const title = alone ? null : titleOf(line);
  const bare = (alone ?? title) ? null : BARE.exec(line);
  const label = alone ?? title ?? bare;
  if (!label) {
    return null;
  }
  const whole = alone ? `${alone.groups?.lead ?? ""}${announced(alone)}` : line;
  // Another label may come first: "senha tucano, PIN:".
  const named = [...foundIn(NAMED, line)];
  const [first] = named;
  const start = named.at(-1)?.index ?? 0;
  const upTo =
    first && (named.length > 1 || bare)
      ? line.slice(0, first.index + first[0].length)
      : whole;
  const sure = isSure(label);
  return {
    after: line.slice(start),
    before: unmarked(line.slice(0, start)).replace(ARTICLE, ""),
    bare: !SIGNED_END.test(line),
    linked: alone?.groups?.word === undefined,
    looks: alone
      ? null
      : (below, given) =>
          (given && (sure || bare !== null)) ||
          (bare === null && looksGiven(below, sure)),
    rank: rankOf(alone !== null, sure),
    text: (shortest([whole, upTo]) ?? whole).trim(),
  };
};

// The label at the end of a longer line, which may hold a password before it.
const endOf = (line: string): Announced | null => {
  const last = SIGNED_END.test(line)
    ? [...foundIn(NAMED, line)].at(-1)
    : undefined;
  const ends =
    last?.groups?.sign !== undefined &&
    last.index + last[0].length === line.length;
  return ends ? announcedBy(line.slice(last.index)) : null;
};

// A line with its keys masked, and where in it a password starts: in `spots`, or
// after the sign of `label`. `open`: where what follows another label starts, before
// all of those.
interface Line {
  columns: Columns;
  label: RegExpExecArray | null;
  labeled: boolean;
  open: { at: number; signed: boolean } | null;
  rank: Rank;
  safe: string;
  spots: number[];
}

interface Spots {
  // Where the first label that was found to be a password's starts.
  from: number;
  label: RegExpExecArray | null;
  spots: number[];
  sure: boolean;
}

const spotsIn = (safe: string, labeled: boolean): Spots => {
  const held = safe.includes(MASK) ? heldIn(safe) : [];
  const loose = labeled ? looseIn(safe) : [];
  const label = labeled ? PASSWORD.exec(safe) : null;
  return {
    from: Math.min(label?.index ?? Infinity, loose[0]?.from ?? Infinity),
    label,
    spots: [...held, ...loose.map(({ spot }) => spot)].toSorted(
      (a, b) => a - b
    ),
    sure: loose.some(({ sure }) => sure),
  };
};

// In a line that holds a password, what follows any other label may be one too, even
// if it doesn't look like it.
const openIn = (
  safe: string,
  { from, spots: [spot = Infinity] }: Spots
): Line["open"] => {
  for (const found of foundIn(NAMED, safe)) {
    const at = found.index + found[0].length;
    if (found.index >= from || at >= spot) {
      return null;
    }
    MASKED.lastIndex = at;
    if (!MASKED.test(safe)) {
      const { says, sign } = found.groups ?? {};
      return BESIDE.test(safe.slice(at, spot))
        ? null
        : { at, signed: (sign ?? says) !== undefined };
    }
  }
  return null;
};

const readLine = (written: string, next: string, over: Columns): Line => {
  const labeled = LABELED.test(written);
  const kept = hidden(written);
  const { all, columns, row, sure } =
    labeled || over.size > 0
      ? tableRow(kept, next, over)
      : { all: kept, columns: over, row: kept, sure: false };
  const found = spotsIn(row, labeled);
  const named = kept !== written || found.label !== null;
  const holds = named || row !== kept || found.spots.length > 0;
  const safe = holds ? all : row;
  const there = safe === row ? found : spotsIn(safe, labeled);
  return {
    columns,
    label: there.label,
    labeled,
    open: holds && labeled ? openIn(safe, there) : null,
    rank: rankOf(named, sure || found.sure),
    safe,
    spots: there.spots,
  };
};

// Up to where the first password starts, whichever way it was found.
const foundAt = ({ label, safe, spots: [spot] }: Line): string | undefined =>
  shortest([
    ...(spot === undefined ? [] : [safe.slice(0, spot)]),
    ...(label ? [`${safe.slice(0, label.index)}${announced(label)}`] : []),
  ]);

const shownOf = (line: Line): string => {
  const { open, safe } = line;
  if (open) {
    const shown = safe.slice(0, open.at);
    return `${open.signed ? shown : `${shown.trimEnd()} `}${MASK}`;
  }
  const shown = foundAt(line);
  return shown === undefined ? safe : `${shown}${MASK}`;
};

// Where to hide words that nobody else should read. After a label with no sign there
// may be just a sentence.
const hiddenAt = ({ open, spots }: Line): number[] =>
  open?.signed === true ? [open.at, ...spots] : spots;

const saidOf = (line: Line): string => {
  const { label, safe } = line;
  const rest = cover(safe, hiddenAt(line), WHOLE_WORD);
  return label
    ? swap(rest, PASSWORD_WORD, ({ 0: all, groups }) =>
        all.slice(0, all.length - (groups?.first?.length ?? 0))
      )
    : rest;
};

const sureOf = (line: Line): string => {
  const { label, safe } = line;
  const rest = cover(safe, hiddenAt(line), WHOLE_SENTENCE);
  return label ? swap(rest, PASSWORD_SENTENCE, announced) : rest;
};

// Whether the line under the one that announced it is a password. One with another
// further along may start with it.
const isBelow = (line: Line, head: Announced, given: boolean): boolean => {
  const [own = ""] = (given ? OWN.exec(line.safe) : null) ?? [];
  const itsOwn = given && (foundAt(line) ?? line.safe).length <= own.length;
  return (
    !itsOwn && (head.looks === null || head.looks(unmarked(line.safe), given))
  );
};

// The same of what comes before the label of a line that announces another, or of all
// of it when its label has no sign.
const isBefore = (next: Announced, { looks }: Announced): boolean => {
  const said = next.bare ? next.before + next.after.trim() : next.before;
  return /[\p{L}\p{N}]/u.test(said) && (looks === null || looks(said, false));
};

// The same line without the words before its label, which the one above may have
// announced.
const without = (next: Announced): Announced =>
  next.before === ""
    ? next
    : (announcedBy(next.after) ?? { ...next, text: next.after.trim() });

// A label at the end of a longer line, or one with something between brackets. What
// comes under it is a password only if that line holds one: the steps to change it
// come there too.
const farOf = (line: string): Announced | null => {
  const last = TAIL.exec(line);
  if (!last) {
    return null;
  }
  const after = line.slice(last.index);
  const near = announcedBy(after);
  return {
    after,
    bare: true,
    linked: true,
    rank: 2,
    text: after.trim(),
    ...near,
    before: unmarked(line.slice(0, last.index)),
    looks: (_, held) => held,
  };
};

const nextOf = (line: string, given: boolean): Announced | null =>
  given ? endOf(line) : (announcedBy(line) ?? farOf(line));

interface Masked {
  // There may be more than what is here.
  more: boolean;
  secrets: Map<string, Rank>;
  said: string;
  sure: string;
}

// `secrets`: the lines that hold a password or a key, all of it masked. In a
// sentence, what follows "password:" may be anything, so the rest is looked for in
// two texts: an address where only its first word is masked (`said`), and a number
// or a name, which a password may look like, where all of it is (`sure`).
const masked = (text: string): Masked => {
  const secrets = new Map<string, Rank>();
  const count: Record<Rank, number> = { 0: 0, 1: 0, 2: 0 };
  const said: string[] = [];
  const sure: string[] = [];
  const lines = text.split(LINE);
  let more = false;
  let head: Announced | null = null;
  let columns = NO_COLUMNS;
  const keep = (shown: string, rank: Rank): void => {
    const was = secrets.get(shown);
    if (was !== undefined && was <= rank) {
      return;
    }
    if (count[rank] === MOST) {
      more = true;
      return;
    }
    secrets.set(shown, rank);
    count[rank] += 1;
  };
  for (const [at, written] of lines.entries()) {
    if (written.trim() === "") {
      columns = NO_COLUMNS;
      continue;
    }
    // The list holds no more, and these come first.
    if (count[0] === MOST) {
      more = true;
      break;
    }
    const line = readLine(written, lines[at + 1] ?? "", columns);
    ({ columns } = line);
    const { safe } = line;
    const given = line.label !== null || line.spots.length > 0;
    const next = line.labeled ? nextOf(safe, given) : null;
    if (head !== null && NOTHING.test(safe.trim())) {
      said.push(safe);
      sure.push(safe);
      continue;
    }
    const below =
      head !== null &&
      (next && !given ? isBefore(next, head) : isBelow(line, head, given));
    if (head !== null && below) {
      const rest = unmarked(saidOf(line));
      keep(clip(`${head.text} ${MASK}`), head.rank);
      said.push(
        head.linked || !ADDRESSED.test(rest)
          ? cover(rest, [0], WHOLE_WORD)
          : rest
      );
      sure.push(cover(unmarked(sureOf(line)), [0], WHOLE_SENTENCE));
    } else {
      const shown = shownOf(line);
      if (shown !== written) {
        keep(clip(shown.trim()), line.rank);
      }
      said.push(saidOf(line));
      sure.push(sureOf(line));
    }
    head = next && head ? without(next) : next;
  }
  return { more, said: said.join("\n"), secrets, sure: sure.join("\n") };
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

// The place in the list when not all fit: the secrets by their rank, what isn't one,
// and the many that a column of tokens may bring.
const OTHERS = 3;
const LAST = 4;

const order = ({ kind }: AgentFileFinding): number =>
  AGENT_FILE_FINDINGS.indexOf(kind);

// `texts`: what is written, by the name of whose it is. `people`: the names of
// those here. The most serious come first. `more`: not all of it fits.
export function findingsIn(
  texts: readonly { text: string; where: string }[],
  people: readonly string[]
): { findings: AgentFileFinding[]; more: boolean } {
  const names = namesOf(people);
  let more = false;
  let first = DOUBTED;
  const found = texts.flatMap(({ text, where }) => {
    const read = masked(text);
    more ||= read.more;
    const { said, secrets, sure } = read;
    const places = new Map<string, number>(secrets);
    const doubted = [...secrets].filter(([, rank]) => rank === 2);
    for (const [shown] of doubted.slice(first)) {
      places.set(shown, LAST);
    }
    first = Math.max(0, first - doubted.length);
    const kinds = {
      email: matches(said, EMAIL),
      link: matches(said, LINK),
      number: numbers(sure),
      person: names.flatMap((pattern) => matches(sure, pattern)),
      secret: [...secrets.keys()],
    };
    return AGENT_FILE_FINDINGS.flatMap((kind) =>
      [...new Set(kinds[kind].map(clip))].map((shown) => ({
        finding: { kind, text: shown, where },
        place: (kind === "secret" ? places.get(shown) : undefined) ?? OTHERS,
      }))
    );
  });
  const kinds = found.toSorted((a, b) => order(a.finding) - order(b.finding));
  const kept = new Set(
    kinds.toSorted((a, b) => a.place - b.place).slice(0, MOST)
  );
  return {
    findings: kinds
      .filter((one) => kept.has(one))
      .map(({ finding }) => finding),
    more: more || found.length > MOST,
  };
}
