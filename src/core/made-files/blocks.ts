// What a model wrote for a document, read as the few parts a document of ours has: headings, paragraphs, list items,
// tables, code and rules, with bold as the only style inside a line. It takes the Markdown the agent is asked for
// (src/shared/agent-made-files.ts) and nothing else of it: HTML is text like any other, a picture is its description,
// and a link is its words with the whole address beside them, so nobody clicks on what they can't read.
//
// The text may be anything, so every pattern here has a bound: a line is read in time proportional to its length.

export interface Run {
  bold: boolean;
  text: string;
}
export type Line = Run[];
export type Block =
  | { kind: "heading"; level: 1 | 2 | 3; line: Line }
  | { kind: "paragraph"; line: Line }
  | { kind: "item"; depth: number; line: Line; number?: number }
  | { kind: "code"; text: string }
  // The first row is the header.
  | { kind: "table"; rows: Line[][] }
  | { kind: "rule" };

// `rows`: of all the tables of a document together.
export const TABLE = { columns: 30, rows: 2000 } as const;
const DEEPEST = 3;
const TAB = "    ";

// Half of a character, which a cut can leave behind and no file can carry.
export const wellFormed = (text: string): string =>
  text.replaceAll(/\p{Surrogate}/gu, "\uFFFD");

// The letters of a text, never half of one.
export const lettersOf = (text: string): string[] =>
  Array.from(text, (letter) => letter);

const LEVELS = [1, 2, 3] as const;
const levelOf = (signs = "#"): 1 | 2 | 3 => LEVELS[signs.length - 1] ?? 3;

// What no file here may carry: controls but for the line break and the tab, halves of a character, code points
// that are none, which XML refuses, and the marks that turn text around, which make an address read as another.
export const cleanText = (text: string): string =>
  wellFormed(text)
    .normalize("NFC")
    .replaceAll(/\r\n?|[\u2028\u2029]/gu, "\n")
    .replaceAll(/[^\P{Cc}\t\n]|[\u202A-\u202E\u2066-\u2069\uFFFE\uFFFF]/gu, "");

// Models wrap a whole file in a code fence, asked or not. One that was cut halfway has no end, and one that says it
// is Markdown may have code of its own inside.
export function unfenced(text: string): string {
  const lines = text.trim().split("\n");
  const label = /^```(?<label>[\w-]{0,20})\s*$/u.exec(lines[0] ?? "")?.groups
    ?.label;
  if (label === undefined) {
    return text;
  }
  const fences = lines.flatMap((line, at) =>
    line.trimStart().startsWith("```") ? [at] : []
  );
  const last = fences.at(-1) ?? 0;
  const closed = fences.length % 2 === 0 && lines[last]?.trim() === "```";
  const wraps =
    /^(?:markdown|md)$/iu.test(label) ||
    (fences.length === 1 && /^(?:csv)?$/iu.test(label)) ||
    (fences.length === 2 && closed && last === lines.length - 1);
  return wraps
    ? lines
        .filter((_line, at) => at !== 0 && !(closed && at === last))
        .join("\n")
    : text;
}

const LINK = /!?\[(?<words>[^[\]\n]{0,500})\]\((?<address>[^()\s]{1,1000})\)/gu;
const ESCAPED = /\\(?<sign>[!-/:-@[-`{-~])/gu;

const plain = (text: string): string =>
  text
    .replaceAll(LINK, (_all, words: string, address: string) =>
      words === "" || words === address ? address : `${words} (${address})`
    )
    .replaceAll(/(?<!`)`(?<code>[^`\n]{1,500})`(?!`)/gu, "$<code>")
    .replaceAll(
      /(?<![\p{L}\p{N}*])\*(?<words>[^\s*](?:[^*\n]{0,500}[^\s*])?)\*(?![\p{L}\p{N}*])/gu,
      "$<words>"
    )
    .replaceAll(ESCAPED, "$<sign>");

// A line's words, its bold ones apart.
export function runsOf(text: string): Line {
  const runs: Line = [];
  let from = 0;
  for (const found of text.matchAll(
    /(?<!\\)\*\*(?<words>[^\s*](?:[^*\n]{0,1000}[^\s*])?)\*\*/gu
  )) {
    runs.push(
      { bold: false, text: plain(text.slice(from, found.index)) },
      { bold: true, text: plain(found.groups?.words ?? "") }
    );
    from = found.index + found[0].length;
  }
  runs.push({ bold: false, text: plain(text.slice(from)) });
  return runs.filter((run) => run.text !== "");
}

// A table's row, without the bars around it.
function cellsOf(line: string): Line[] {
  const inside = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
  return inside
    .split(/(?<!\\)\|/u)
    .slice(0, TABLE.columns)
    .map((cell) =>
      runsOf(
        cell
          .trim()
          .replaceAll("\\|", "|")
          .replaceAll(/<br ?\/?>/giu, " ")
      )
    );
}

const isRow = (line: string | undefined): line is string =>
  line !== undefined && line.trim().startsWith("|");
const isDivider = (line: string | undefined): boolean =>
  line !== undefined &&
  line.includes("-") &&
  line.includes("|") &&
  /^[\s|:-]+$/u.test(line);

const HEADING = /^ {0,3}(?<signs>#{1,6})[ \t]+(?<words>.*)$/u;
const ITEM =
  /^(?<space>[ \t]{0,40})(?:[-*+•]|(?<number>\d{1,6})[.)])[ \t]+(?<words>.*)$/u;
const RULE = /^ {0,3}(?:-[ \t]*){3,}$|^ {0,3}(?:\*[ \t]*){3,}$/u;

// `cut`: some of a table was left out.
export function blocksOf(text: string): { blocks: Block[]; cut: boolean } {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  let cut = false;
  let room = TABLE.rows;
  let words: string[] = [];
  const paragraph = (): void => {
    const line = runsOf(words.join(" "));
    if (line.length > 0) {
      blocks.push({ kind: "paragraph", line });
    }
    words = [];
  };
  let at = 0;
  // Reads one part and leaves `at` after it.
  const table = (): void => {
    const rows = [cellsOf(lines[at] ?? "")];
    const wide = (lines[at] ?? "").split("|").length > TABLE.columns + 2;
    at += 2;
    while (isRow(lines[at])) {
      if (room > 0) {
        rows.push(cellsOf(lines[at] ?? ""));
        room -= 1;
      } else {
        cut = true;
      }
      at += 1;
    }
    cut ||= wide;
    blocks.push({ kind: "table", rows });
  };
  const code = (): void => {
    const inside: string[] = [];
    at += 1;
    while (
      at < lines.length &&
      !(lines[at] ?? "").trimStart().startsWith("```")
    ) {
      inside.push((lines[at] ?? "").replaceAll("\t", TAB));
      at += 1;
    }
    at += 1;
    if (inside.some((l) => l.trim() !== "")) {
      blocks.push({ kind: "code", text: inside.join("\n") });
    }
  };
  while (at < lines.length) {
    const line = lines[at] ?? "";
    const heading = HEADING.exec(line)?.groups;
    const item = ITEM.exec(line)?.groups;
    if (isRow(line) && isDivider(lines[at + 1])) {
      paragraph();
      table();
      continue;
    }
    if (line.trimStart().startsWith("```")) {
      paragraph();
      code();
      continue;
    }
    at += 1;
    if (line.trim() === "") {
      paragraph();
    } else if (RULE.test(line)) {
      paragraph();
      blocks.push({ kind: "rule" });
    } else if (heading !== undefined) {
      paragraph();
      const said = runsOf((heading.words ?? "").replace(/[ \t]#+[ \t]*$/u, ""));
      if (said.length > 0) {
        blocks.push({
          kind: "heading",
          level: levelOf(heading.signs),
          line: said,
        });
      }
    } else if (item === undefined) {
      words.push(line.trim().replace(/^>[ \t]?/u, ""));
    } else {
      paragraph();
      const said = runsOf(item.words ?? "");
      const space = (item.space ?? "").replaceAll("\t", TAB).length;
      if (said.length > 0) {
        blocks.push({
          depth: Math.min(Math.floor(space / 2), DEEPEST),
          kind: "item",
          line: said,
          ...(item.number === undefined ? {} : { number: Number(item.number) }),
        });
      }
    }
  }
  paragraph();
  return { blocks, cut };
}

export const wordsOf = (line: Line): string =>
  line.map((run) => run.text).join("");
