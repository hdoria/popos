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
// What it opens, which the warning shows: "do banco (loja 2)", "_DO_BANCO". Only
// plain names, since a sentence may say the password before the sign.
const VERB = String.raw`(?:é|eh|era|foi|são|está|fica|será|es|son|is|are|was)(?!\p{L})`;
const JOIN = String.raw`(?:e|y|and|ve|com|con|with|no|na|nos|nas|em|en|on|in|at)(?![\p{L}-])`;
const WORD = String.raw`(?:(?!${VERB}|${JOIN})[\p{L}\p{M}'’]{1,20}|\d{1,2}(?![\p{L}\p{N}]))`;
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
const WAITING = new RegExp(
  String.raw`(?<=[:=])[*_\x60]{1,3}(?=\s|$)|(?<=[:=][*_\x60]{0,3}\s{1,3})(?=[^\s\p{L}\p{N}])${SIGNS}(?=\S)|${BLANK}`,
  "gu"
);
const START = String.raw`(?![*_\x60]{1,3}\s*$)\S`;
const PASSWORD = new RegExp(`(?:${HEAD}|${AFAR})${START}`, "iu");
// Up to where its sentence ends, and its first word: only to look for the rest in
// what comes after.
const SENTENCE = String.raw`${START}.*?(?=[.;]\s|$)`;
const PASSWORD_SENTENCE = new RegExp(`(?:${HEAD}|${AFAR})${SENTENCE}`, "giu");
// A link right after the label is the password. After a sentence, or further along
// the line, it is an address like any other.
const FIRST_WORD = String.raw`${SIGNS}${START}(?:(?<=\[)[^\]\n]{1,80}\]\()?\S*`;
const NOT_LINK = String.raw`(?!${SIGNS}https?:\/\/)`;
const PASSWORD_WORD = new RegExp(
  `(?:${HEAD}|${NEAR}|${AFAR}${NOT_LINK})(?<first>${FIRST_WORD})`,
  "giu"
);
// A line that only announces a password, in a list or a title too: it is on the
// next one that says something.
const ALONE = new RegExp(
  String.raw`^(?<lead>[\s>#*+_\x60\d.)-]{0,12}(?:[\p{L}\p{N}:,]{1,30}[ /_-]{1,3}){0,3})(?:${HEAD}|${NEAR}|${AFAR})$`,
  "iu"
);
const WHOLE_SENTENCE = new RegExp(SENTENCE, "uy");
const WHOLE_WORD = new RegExp(FIRST_WORD, "iuy");
const ADDRESSED = /^https?:\/\//iu;

// A label with no sign after it, or one that means other things ("pass", "PIN"),
// counts only when what follows looks like a password. "Chave" and "token" head
// lists of anything, so there it has to look like a code.
const SURE = String.raw`(?<![\p{L}\p{N}])(?:(?:${PLAIN}|${ENGLISH})${ENDS}|(?<!\p{L}-)${OUTSIDE}(?:pass|pin)(?![\p{L}\p{N}_]))`;
const LABEL = String.raw`[*_\x60]{0,3}(?<lead>(?:[\p{L}\p{N}-]{1,20}[ _]){0,3})(?:(?<sure>${SURE})|${KEY}${ENDS}|${TOKEN})${OPENS}[*_\x60]{0,3}`;
const DASH = String.raw`[*_\x60]{0,3}\s{1,3}[\u2013\u2014-]\s{1,3}`;
const LOOSE = new RegExp(
  String.raw`(?:(?<sure>${SURE})|${KEY}${ENDS}|${TOKEN})${OPENS}${BRACKETS}(?:(?<verb>\s{1,3}${VERB}\s{1,3})|${DASH}|${SIGN})(?=(?<value>${START}[^,;|(]{0,199}))`,
  "giu"
);
const TITLE = [
  String.raw`\s{0,3}#{1,6}\s{1,3}${LABEL}`,
  String.raw`\s{0,3}(?=[*_]{2})${LABEL}(?<=[*_]{2})`,
  String.raw`[\s>#*+\d.)-]{0,12}${LABEL}${SIGN}`,
].map((title) => new RegExp(String.raw`^${title}\s*$`, "iu"));
// A line with a label of its own, right at its start, isn't what the one above
// announced.
const OWN = new RegExp(
  String.raw`^\s*(?:(?:[*+>-]|\d{1,3}[.)])\s+)?[*_\x60]{0,3}(?:(?:[ao]s?|the|la|el)\s)?(?:${SURE}|${KEY}${ENDS}|${TOKEN})${OPENS}(?:\s${VERB}|${DASH}|${SIGN})`,
  "iu"
);
const CELL = new RegExp(String.raw`^\s*${LABEL}\s*$`, "iu");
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

// What is shown of the line that announces a password.
const announced = (found: RegExpExecArray): string =>
  found.groups?.head ?? `${found.groups?.word ?? found.groups?.near ?? ""} `;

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
  const waiting = line.replaceAll(WAITING, (found) =>
    found.replaceAll(/[\S\u2001]/gu, (sign) => {
      signs.push(sign);
      return BLANK;
    })
  );
  const back = signs.values();
  const safe = maskSecrets(waiting).replaceAll(
    BLANK,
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

const looseIn = (text: string): number[] =>
  Array.from(text.matchAll(LOOSE), (found) => {
    const { sure, value = "", verb } = found.groups ?? {};
    const first = QUOTE.exec(text)?.[0].length === found.index;
    const signed = /[:=]/u.test(found[0]);
    const known = sure !== undefined && verb === undefined && (first || signed);
    return (known || !signed) && looksGiven(value.trim(), known)
      ? found.index + found[0].length
      : -1;
  }).filter((spot) => spot !== -1);

// Where the cells that hold passwords are in a row, and whether the label of each is
// sure.
type Columns = ReadonlyMap<number, boolean>;

interface Table {
  columns: Columns;
  row: string;
}

const NO_COLUMNS: Columns = new Map();

// In a table, a password is beside its label, or in the column under it.
const tableRow = (row: string, next: string, columns: Columns): Table => {
  if (!row.includes("|")) {
    return { columns: NO_COLUMNS, row };
  }
  if (RULE.test(row)) {
    return { columns, row };
  }
  const cells = row.split(BAR);
  const labels = new Map<number, boolean>();
  for (const [at, cell] of cells.entries()) {
    const label = LABELED.test(cell) ? CELL.exec(cell) : null;
    if (label) {
      labels.set(at, isSure(label));
    }
  }
  if (next.includes("|") && next.includes("-") && RULE.test(next)) {
    return { columns: labels, row };
  }
  // By cell: a row may have few, under a title with a great many.
  const hiding = cells.map((cell, at) => {
    const sure = [columns.get(at), labels.get(at - 1)].filter(
      (label) => label !== undefined
    );
    return sure.length > 0 && looksGiven(cell.trim(), sure.includes(true))
      ? ` ${MASK} `
      : cell;
  });
  return { columns, row: hiding.join("|") };
};

// The line that announced a password and ended there: what follows it is one if it
// `looks` like one, where the label alone doesn't say so.
interface Announced {
  linked: boolean;
  looks: ((text: string, given: boolean) => boolean) | null;
  text: string;
}

const announcedBy = (line: string): Announced | null => {
  const alone = ALONE.exec(line);
  if (alone) {
    return {
      linked: alone.groups?.word === undefined,
      looks: null,
      text: `${alone.groups?.lead ?? ""}${announced(alone)}`.trim(),
    };
  }
  for (const pattern of TITLE) {
    const title = pattern.exec(line);
    if (title) {
      const sure = isSure(title);
      return {
        linked: true,
        looks: (text, given) => (given && sure) || looksGiven(text, sure),
        text: line.trim(),
      };
    }
  }
  return null;
};

// A line with its keys masked, and where in it a password starts: in `spots`, or
// after the sign of `label`.
interface Line {
  columns: Columns;
  label: RegExpExecArray | null;
  labeled: boolean;
  safe: string;
  spots: number[];
}

const readLine = (line: string, next: string, over: Columns): Line => {
  const labeled = LABELED.test(line);
  const { columns, row } =
    labeled || over.size > 0
      ? tableRow(hidden(line), next, over)
      : { columns: over, row: hidden(line) };
  const held = row.includes(MASK) ? heldIn(row) : [];
  return {
    columns,
    label: labeled ? PASSWORD.exec(row) : null,
    labeled,
    safe: row,
    spots: labeled
      ? [...held, ...looseIn(row)].toSorted((a, b) => a - b)
      : held,
  };
};

// Up to where the first password starts, whichever way it was found.
const shownOf = ({ label, safe, spots: [spot] }: Line): string => {
  const cuts = [
    ...(spot === undefined ? [] : [safe.slice(0, spot)]),
    ...(label ? [`${safe.slice(0, label.index)}${announced(label)}`] : []),
  ].toSorted((a, b) => a.length - b.length);
  return cuts[0] === undefined ? safe : `${cuts[0]}${MASK}`;
};

const saidOf = ({ label, safe, spots }: Line): string => {
  const rest = cover(safe, spots, WHOLE_WORD);
  return label
    ? swap(rest, PASSWORD_WORD, ({ 0: all, groups }) =>
        all.slice(0, all.length - (groups?.first?.length ?? 0))
      )
    : rest;
};

const sureOf = ({ label, safe, spots }: Line): string => {
  const rest = cover(safe, spots, WHOLE_SENTENCE);
  return label ? swap(rest, PASSWORD_SENTENCE, announced) : rest;
};

const unmarked = (text: string): string =>
  text.slice(MARK.exec(text)?.[0].length ?? 0).trim();

// Whether the line under the one that announced it is a password. One with another
// further along may start with it.
const isBelow = (line: Line, head: Announced, given: boolean): boolean => {
  const [own = ""] = (given ? OWN.exec(line.safe) : null) ?? [];
  const itsOwn = given && shownOf(line).length - MASK.length <= own.length;
  return (
    !itsOwn && (head.looks === null || head.looks(unmarked(line.safe), given))
  );
};

interface Masked {
  secrets: Set<string>;
  said: string;
  sure: string;
}

// `secrets`: the lines that hold a password or a key, all of it masked. In a
// sentence, what follows "password:" may be anything, so the rest is looked for in
// two texts: an address where only its first word is masked (`said`), and a number
// or a name, which a password may look like, where all of it is (`sure`).
const masked = (text: string): Masked => {
  const secrets = new Set<string>();
  const said: string[] = [];
  const sure: string[] = [];
  const lines = text.split(LINE);
  let head: Announced | null = null;
  let columns = NO_COLUMNS;
  for (const [at, written] of lines.entries()) {
    // The list holds no more, and these come first.
    if (secrets.size === MOST) {
      break;
    }
    if (written.trim() === "") {
      columns = NO_COLUMNS;
      continue;
    }
    const line = readLine(written, lines[at + 1] ?? "", columns);
    ({ columns } = line);
    const { safe } = line;
    const given = line.label !== null || line.spots.length > 0;
    const next = line.labeled && !given ? announcedBy(safe) : null;
    if (head !== null && NOTHING.test(safe.trim())) {
      said.push(safe);
      sure.push(safe);
      continue;
    }
    if (head !== null && !next && isBelow(line, head, given)) {
      const below = unmarked(saidOf(line));
      secrets.add(clip(`${head.text} ${MASK}`));
      said.push(
        head.linked || !ADDRESSED.test(below)
          ? cover(below, [0], WHOLE_WORD)
          : below
      );
      sure.push(cover(unmarked(sureOf(line)), [0], WHOLE_SENTENCE));
    } else {
      const shown = shownOf(line);
      if (shown !== written) {
        secrets.add(clip(shown.trim()));
      }
      said.push(saidOf(line));
      sure.push(sureOf(line));
    }
    head = next;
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
      secret: [...secrets],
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
