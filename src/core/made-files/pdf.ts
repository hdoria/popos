// A document as a PDF: A4 pages with the fonts every reader has, so nothing is embedded and nothing is fetched. It
// has no script, no form and no link, and what it says goes in as numbers (hex strings), so no text of the model can
// end one and start anything else.
import { deflateSync } from "node:zlib";

import { lettersOf } from "./blocks";
import type { Block, Line, Run } from "./blocks";
import {
  CODE_WIDTH,
  drawable,
  FIRST_CODE,
  hexOf,
  widthOf,
  widthsOf,
} from "./pdf-letters";
import type { Font } from "./pdf-letters";

const PAGE = { height: 842, margin: 56, width: 595 } as const;
const BODY = PAGE.width - 2 * PAGE.margin;
const TOP = PAGE.height - PAGE.margin;
const BOTTOM = PAGE.margin;
const TEXT = 11;
const CODE = 9;
const HEADINGS = { 1: 20, 2: 15, 3: 12.5 } as const;
const LEADING = 1.4;
const INDENT = 18;
const PAD = 4;

interface Piece {
  font: Font;
  text: string;
  width: number;
}
type Row = Piece[];

const piece = (text: string, font: Font, size: number): Piece => ({
  font,
  text,
  width: widthOf(text, font, size),
});
const widthOfRow = (row: Row): number =>
  row.reduce((sum, p) => sum + p.width, 0);

// A piece as the parts of it that fit in `width`, for a word longer than its line.
function broken(whole: Piece, size: number, width: number): Piece[] {
  if (whole.width <= width) {
    return [whole];
  }
  const parts: Piece[] = [];
  let text = "";
  let used = 0;
  for (const letter of whole.text) {
    const wide = widthOf(letter, whole.font, size);
    if (text !== "" && used + wide > width) {
      parts.push({ font: whole.font, text, width: used });
      text = "";
      used = 0;
    }
    text += letter;
    used += wide;
  }
  parts.push({ font: whole.font, text, width: used });
  return parts;
}

// The words of a line, each with the pieces it has when part of it is bold.
function wordsOf(line: Line, size: number, heavy: boolean): Row[] {
  const words: Row[] = [[]];
  for (const run of line) {
    const font = heavy || run.bold ? "bold" : "regular";
    for (const [i, part] of run.text.split(/\s+/u).entries()) {
      if (i > 0) {
        words.push([]);
      }
      if (part !== "") {
        words.at(-1)?.push(piece(part, font, size));
      }
    }
  }
  return words.filter((word) => word.length > 0);
}

function wrapped(
  line: Line,
  size: number,
  width: number,
  heavy = false
): Row[] {
  const rows: Row[] = [];
  let row: Row = [];
  let used = 0;
  for (const word of wordsOf(line, size, heavy)) {
    const space = piece(" ", heavy ? "bold" : "regular", size);
    const wide = widthOfRow(word);
    if (row.length > 0 && used + space.width + wide > width) {
      rows.push(row);
      row = [];
      used = 0;
    }
    if (row.length > 0) {
      row.push(space);
      used += space.width;
    }
    for (const part of word.flatMap((p) => broken(p, size, width))) {
      if (row.length > 0 && used + part.width > width) {
        rows.push(row);
        row = [];
        used = 0;
      }
      row.push(part);
      used += part.width;
    }
  }
  return row.length > 0 ? [...rows, row] : rows;
}

// How a table's columns share the page: each what its longest line asks for, and none less than its longest word,
// while there is room for that.
function columnsOf(rows: readonly Line[][], size: number): number[] {
  const count = Math.max(...rows.map((row) => row.length));
  const asks = Array.from({ length: count }, (_none, c) => {
    let line = 0;
    let word = 0;
    for (const [r, row] of rows.entries()) {
      const words = wordsOf(row[c] ?? [], size, r === 0).map(widthOfRow);
      line = Math.max(
        line,
        words.reduce((a, b) => a + b + size / 4, 0)
      );
      word = Math.max(word, ...words);
    }
    const share = BODY / count;
    return {
      least: Math.min(Math.max(word, size) + 2 * PAD, share),
      most: Math.min(line + 2 * PAD, BODY * 0.6),
    };
  });
  const least = asks.reduce((sum, a) => sum + a.least, 0);
  const more = asks.map((a) => Math.max(a.most - a.least, 1));
  const all = more.reduce((a, b) => a + b, 0);
  return asks.map((a, i) => a.least + ((BODY - least) * (more[i] ?? 0)) / all);
}

const at = (n: number): string => n.toFixed(2);

class Pages {
  readonly pages: string[][] = [[]];
  private y = TOP;

  // Room for this much, on this page or on a new one. Says whether it is a new one.
  room(height: number): boolean {
    if (this.y - height >= BOTTOM || this.y === TOP) {
      return false;
    }
    this.pages.push([]);
    this.y = TOP;
    return true;
  }

  fits(height: number): boolean {
    return this.y - height >= BOTTOM;
  }

  gap(height: number): void {
    if (this.y !== TOP) {
      this.y -= height;
    }
  }

  down(height: number): void {
    this.y -= height;
  }

  // One row of text with its top at the current height. Moves nothing.
  write(row: Row, x: number, size: number): void {
    const base = this.y - size * 1.05;
    let from = x;
    for (const p of row) {
      if (p.text.trim() !== "") {
        this.draw(
          `BT /${p.font} ${size} Tf ${at(from)} ${at(base)} Td ${hexOf(p.text)} Tj ET`
        );
      }
      from += p.width;
    }
  }

  // A band across the page, behind what is written next.
  band(height: number): void {
    this.draw(
      `q 0.95 g ${PAGE.margin} ${at(this.y - height)} ${BODY} ${at(height)} re f Q`
    );
  }

  line(): void {
    this.draw(
      `q 0.8 G 0.5 w ${PAGE.margin} ${at(this.y)} m ${PAGE.margin + BODY} ${at(this.y)} l S Q`
    );
  }

  private draw(operation: string): void {
    this.pages.at(-1)?.push(operation);
  }
}

function writeRows(
  on: Pages,
  rows: readonly Row[],
  x: number,
  size: number
): void {
  for (const row of rows) {
    on.room(size * LEADING);
    on.write(row, x, size);
    on.down(size * LEADING);
  }
}

// How many lines the longest cell of a row takes.
const linesOf = (row: readonly Row[][]): number =>
  Math.max(1, ...row.map((cell) => cell.length));

function writeTable(on: Pages, rows: readonly Line[][]): void {
  const count = Math.max(...rows.map((row) => row.length));
  const small = count <= 10 ? 8 : 6;
  const size = count <= 6 ? 9.5 : small;
  const high = size * LEADING;
  const widths = columnsOf(rows, size);
  const cells = (row: Line[], heavy: boolean): Row[][] =>
    widths.map((w, c) => wrapped(row[c] ?? [], size, w - 2 * PAD, heavy));
  // Some lines of a row, from one on, with what they need above and below.
  const draw = (row: Row[][], from: number, lines: number): void => {
    on.down(PAD);
    for (let l = from; l < from + lines; l += 1) {
      let x: number = PAGE.margin;
      for (const [c, cell] of row.entries()) {
        on.write(cell[l] ?? [], x + PAD, size);
        x += widths[c] ?? 0;
      }
      on.down(high);
    }
    on.down(PAD);
    on.line();
  };
  const [first = [], ...rest] = rows;
  const head = cells(first, true);
  const headLines = linesOf(head);
  const headHigh = headLines * high + 2 * PAD;
  // A header that takes a third of the page isn't said again on the next.
  const again = headHigh < (TOP - BOTTOM) / 3;
  const header = (): void => {
    if (again) {
      on.band(headHigh);
      draw(head, 0, headLines);
    }
  };
  const body = rest.map((row) => cells(row, false));
  if (again) {
    // Never alone at the end of a page.
    const next = linesOf(body[0] ?? []) * high + 2 * PAD;
    on.room(headHigh + Math.min(next, (TOP - BOTTOM) / 3));
    header();
  }
  for (const row of again ? body : [head, ...body]) {
    const lines = linesOf(row);
    const whole = lines * high + 2 * PAD;
    // Moved to the next page whole when it fits in one; else it goes on from page to page.
    if (!on.fits(whole) && whole <= TOP - BOTTOM - headHigh && on.room(whole)) {
      header();
    }
    let from = 0;
    while (from < lines) {
      if (on.room(high + 2 * PAD)) {
        header();
      }
      let some = 1;
      while (from + some < lines && on.fits((some + 1) * high + 2 * PAD)) {
        some += 1;
      }
      draw(row, from, some);
      from += some;
    }
  }
}

function writeCode(on: Pages, text: string): void {
  const most = Math.floor((BODY - 2 * PAD) / ((CODE_WIDTH * CODE) / 1000));
  const high = CODE * LEADING;
  for (const line of text.split("\n")) {
    const letters = lettersOf(line);
    for (let i = 0; i === 0 || i < letters.length; i += most) {
      on.room(high);
      on.band(high);
      const part = letters.slice(i, i + most).join("");
      on.write([piece(part, "code", CODE)], PAGE.margin + PAD, CODE);
      on.down(high);
    }
  }
}

function writeBlock(on: Pages, block: Block): void {
  switch (block.kind) {
    case "heading": {
      const size = HEADINGS[block.level];
      const rows = wrapped(block.line, size, BODY, true);
      on.gap(size * 0.8);
      // Never the last thing on a page.
      on.room(rows.length * size * LEADING + 3 * TEXT * LEADING);
      writeRows(on, rows, PAGE.margin, size);
      on.gap(3);
      break;
    }
    case "item": {
      const x = PAGE.margin + INDENT * (block.depth + 1);
      const sign = piece(
        block.number === undefined ? "•" : `${block.number}.`,
        "regular",
        TEXT
      );
      on.room(TEXT * LEADING);
      on.write([sign], x - sign.width - 5, TEXT);
      const width = PAGE.margin + BODY - x;
      writeRows(on, wrapped(block.line, TEXT, width), x, TEXT);
      on.gap(2);
      break;
    }
    case "code": {
      writeCode(on, block.text);
      on.gap(8);
      break;
    }
    case "table": {
      writeTable(on, block.rows);
      on.gap(10);
      break;
    }
    case "rule": {
      on.gap(4);
      on.room(8);
      on.line();
      on.gap(8);
      break;
    }
    case "paragraph": {
      writeRows(on, wrapped(block.line, TEXT, BODY), PAGE.margin, TEXT);
      on.gap(7);
      break;
    }
    default: {
      break;
    }
  }
}

// The same block with the letters the fonts have, or undefined when it has one they don't.
function drawableBlock(block: Block): Block | undefined {
  let ok = true;
  const text = (said: string): string => {
    const as = drawable(said);
    ok &&= as !== undefined;
    return as ?? "";
  };
  const line = (l: Line): Line =>
    l.map((run): Run => ({ bold: run.bold, text: text(run.text) }));
  let out: Block = block;
  if (block.kind === "table") {
    out = { kind: "table", rows: block.rows.map((row) => row.map(line)) };
  } else if (block.kind === "code") {
    out = { kind: "code", text: text(block.text) };
  } else if (block.kind !== "rule") {
    out = { ...block, line: line(block.line) };
  }
  return ok ? out : undefined;
}

const FONTS = ["bold", "code", "regular"] as const satisfies readonly Font[];

// What a reader that has none of these fonts needs to put another in their place.
const FACES: Record<Font, { name: string; rest: string }> = {
  bold: {
    name: "Helvetica-Bold",
    rest: "/Flags 32 /FontBBox [-170 -228 1003 962] /ItalicAngle 0 /Ascent 718 /Descent -207 /CapHeight 718 /StemV 140",
  },
  code: {
    name: "Courier",
    rest: "/Flags 33 /FontBBox [-23 -250 715 805] /ItalicAngle 0 /Ascent 629 /Descent -157 /CapHeight 562 /StemV 51",
  },
  regular: {
    name: "Helvetica",
    rest: "/Flags 32 /FontBBox [-166 -225 1000 931] /ItalicAngle 0 /Ascent 718 /Descent -207 /CapHeight 718 /StemV 88",
  },
};

const utf16 = (text: string): string =>
  `<feff${Buffer.from(text, "utf16le").swap16().toString("hex")}>`;

function assembled(
  pages: readonly string[][],
  about: { lang: string; title: string }
): Buffer {
  const objects: Buffer[] = [];
  const add = (body: Buffer | string): number =>
    objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, "latin1"));
  // The catalog and the page list are the first two, and say where the rest is.
  add("");
  add("");
  const fonts = FONTS.map((font) => {
    const { name, rest } = FACES[font];
    const face = add(`<< /Type /FontDescriptor /FontName /${name} ${rest} >>`);
    const widths = widthsOf(font);
    const id = add(
      `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding /FirstChar ${FIRST_CODE} /LastChar 255 /Widths [${widths.join(" ")}] /FontDescriptor ${face} 0 R >>`
    );
    return `/${font} ${id} 0 R`;
  });
  const kids = pages.map((page, i) => {
    const number = `${i + 1} / ${pages.length}`;
    const x = (PAGE.width - widthOf(number, "regular", CODE)) / 2;
    const foot = `0.45 g BT /regular ${CODE} Tf ${at(x)} 30 Td ${hexOf(number)} Tj ET`;
    const data = deflateSync(Buffer.from([...page, foot].join("\n"), "latin1"));
    const content = add(
      Buffer.concat([
        Buffer.from(
          `<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n`,
          "latin1"
        ),
        data,
        Buffer.from("\nendstream", "latin1"),
      ])
    );
    return `${add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << ${fonts.join(" ")} >> >> /Contents ${content} 0 R >>`
    )} 0 R`;
  });
  const info = add(`<< /Title ${utf16(about.title)} >>`);
  objects[0] = Buffer.from(
    `<< /Type /Catalog /Pages 2 0 R /Lang ${utf16(about.lang)} /ViewerPreferences << /DisplayDocTitle true >> >>`,
    "latin1"
  );
  objects[1] = Buffer.from(
    `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`,
    "latin1"
  );
  const parts: Buffer[] = [
    Buffer.from("%PDF-1.7\n%\u00E2\u00E3\u00CF\u00D3\n", "latin1"),
  ];
  let size = parts[0]?.length ?? 0;
  const places = objects.map((body, i) => {
    const from = size;
    const whole = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`, "latin1"),
      body,
      Buffer.from("\nendobj\n", "latin1"),
    ]);
    parts.push(whole);
    size += whole.length;
    return `${String(from).padStart(10, "0")} 00000 n \n`;
  });
  const total = objects.length + 1;
  parts.push(
    Buffer.from(
      `xref\n0 ${total}\n0000000000 65535 f \n${places.join("")}trailer\n<< /Size ${total} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${size}\n%%EOF\n`,
      "latin1"
    )
  );
  return Buffer.concat(parts);
}

// Undefined when the text has a letter these fonts can't write.
export function pdfOf(
  blocks: readonly Block[],
  about: { lang: string; title: string }
): Buffer | undefined {
  const ready: Block[] = [];
  for (const block of blocks) {
    const as = drawableBlock(block);
    if (as === undefined) {
      return undefined;
    }
    ready.push(as);
  }
  const on = new Pages();
  for (const block of ready) {
    writeBlock(on, block);
  }
  return assembled(on.pages, about);
}
