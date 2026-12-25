// A table as a spreadsheet of values. No cell is ever a formula: what starts like one is text and stays text when
// somebody edits it, since a value the model copied from a page could otherwise fetch or run something in the
// spreadsheet of whoever opens it.
import { blocksOf, wellFormed, wordsOf } from "./blocks";

export const SHEET = { cell: 32_000, columns: 50, rows: 5000 } as const;
const WIDEST = 60;

// The rows of a CSV. A quote only opens a cell at its start, so 5" inside one is an inch and not the end of the table.
export function csvRows(text: string): string[][] {
  const [first = ""] = text.trimStart().split("\n", 1);
  const has = (sign: string): number => first.split(sign).length;
  const separator = [";", "\t"].find((s) => has(s) > has(",")) ?? ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let closed = false;
  const endCell = (): void => {
    row.push(closed ? cell : cell.trim());
    cell = "";
    closed = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const letter = text[i] ?? "";
    if (quoted) {
      if (letter !== '"') {
        cell += letter;
      } else if (text[i + 1] === '"') {
        cell += letter;
        i += 1;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (letter === '"' && cell.trim() === "" && !closed) {
      cell = "";
      quoted = true;
    } else if (letter === separator) {
      endCell();
    } else if (letter === "\n") {
      endCell();
      rows.push(row);
      row = [];
    } else if (!closed || letter.trim() !== "") {
      cell += letter;
    }
  }
  if (cell !== "" || row.length > 0) {
    endCell();
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((c) => c !== ""));
}

// The table the model wrote, in the CSV it is asked for or in the Markdown it sometimes uses anyway.
// `cut`: there was more than one table takes.
function rowsOf(text: string): { cut: boolean; rows: string[][] } {
  if (text.trimStart().startsWith("|")) {
    const { blocks, cut } = blocksOf(text);
    const table = blocks.find((block) => block.kind === "table");
    if (table !== undefined) {
      const rows = table.rows.map((row) => row.map(wordsOf));
      return { cut: cut || blocks.length > 1, rows };
    }
  }
  return { cut: false, rows: csvRows(text) };
}

// A number as asked for. A code with zeros in front or a card number stays as it was written.
const NUMBER = /^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,14})?$/u;
const isNumber = (cell: string): boolean =>
  NUMBER.test(cell) && cell.replaceAll(/\D/gu, "").length <= 15;
// With more digits a spreadsheet shows a whole number as 5.512E+12, unless its format says otherwise.
const SHOWN = 11;

// Undefined when the text has no table to write. `cut`: some of it was left out.
export async function xlsxOf(
  text: string,
  about: { sheet: string; title: string }
): Promise<{ cut: boolean; data: Buffer } | undefined> {
  const { cut: less, rows: all } = rowsOf(text);
  if (all.length === 0) {
    return undefined;
  }
  let cut = less || all.length > SHEET.rows;
  const { default: ExcelJS } = await import("exceljs");
  const book = new ExcelJS.Workbook();
  book.title = about.title;
  const sheet = book.addWorksheet(about.sheet, {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  const widths: number[] = [];
  for (const [r, cells] of all.slice(0, SHEET.rows).entries()) {
    cut ||= cells.length > SHEET.columns;
    const row = sheet.getRow(r + 1);
    for (const [c, said] of cells.slice(0, SHEET.columns).entries()) {
      cut ||= said.length > SHEET.cell;
      const cell = row.getCell(c + 1);
      if (r > 0 && isNumber(said)) {
        cell.value = Number(said);
        if (/^-?\d+$/u.test(said) && said.length > SHOWN) {
          cell.numFmt = "0";
        }
      } else if (said !== "") {
        cell.value = wellFormed(said.slice(0, SHEET.cell));
        cell.numFmt = "@";
      }
      cell.font = { bold: r === 0 };
      cell.alignment = { vertical: "top", wrapText: said.length > WIDEST };
      widths[c] = Math.min(Math.max(widths[c] ?? 8, said.length + 2), WIDEST);
    }
  }
  for (const [c, width] of widths.entries()) {
    sheet.getColumn(c + 1).width = width;
  }
  return { cut, data: Buffer.from(await book.xlsx.writeBuffer()) };
}
