// The files an agent makes, with no database: what it asked for, the name its file gets, and what is inside each
// kind, opened again with what the app reads people's files with.
import { Readable } from "node:stream";

import ExcelJS from "exceljs";
import JSZip from "jszip";
import { beforeEach, describe, expect, it } from "vitest";

import { blocksOf, cleanText, unfenced } from "../src/core/made-files/blocks";
import { docxOf } from "../src/core/made-files/docx";
import { pdfOf } from "../src/core/made-files/pdf";
import { csvRows, SHEET, xlsxOf } from "../src/core/made-files/xlsx";
import { servedAs } from "../src/core/postgres/attachments";
import { madeFile, titleOf } from "../src/core/postgres/made-files";
import { extractFile } from "../src/core/wiki-extract";
import {
  FILE_TOOL,
  fileCall,
  MADE_FILES,
} from "../src/shared/agent-made-files";
import type { FileFormat } from "../src/shared/agent-made-files";
import { L, setLang } from "../src/shared/lang";

const ABOUT = { lang: "pt-BR", title: "Relatório" };
const HOSTILE =
  '<script>alert(1)</script> <img src="https://evil.example/x.png"> ) Tj ET /JS (app.alert(1)) & ]]> &#60;';
const asked = (format: FileFormat, more: object = {}) => ({
  format,
  message: "Here it is.",
  name: "Report",
  ...more,
});
const whole = { cut: false, limit: 8000 };
const call = (value: unknown, name = FILE_TOOL) => ({
  arguments: typeof value === "string" ? value : JSON.stringify(value),
  name,
});
const plain = (text: string) => ({ bold: false, text });

const docx = async (text: string) => {
  const data = await docxOf(blocksOf(text).blocks, ABOUT);
  const zip = await JSZip.loadAsync(data);
  const xml = (await zip.file("word/document.xml")?.async("string")) ?? "";
  return { data, parts: Object.keys(zip.files).toSorted(), xml };
};
const pdf = (text: string): Buffer => {
  const data = pdfOf(blocksOf(text).blocks, ABOUT);
  if (data === undefined) {
    throw new Error("No PDF");
  }
  return data;
};
const sheet = async (text: string) => {
  const out = await xlsxOf(text, { sheet: "Sheet 1", title: "t" });
  if (out === undefined) {
    throw new Error("No spreadsheet");
  }
  const book = new ExcelJS.Workbook();
  await book.xlsx.read(Readable.from(out.data));
  const [first] = book.worksheets;
  const zip = await JSZip.loadAsync(out.data);
  const xml =
    (await zip.file("xl/worksheets/sheet1.xml")?.async("string")) ?? "";
  return { at: (cell: string) => first?.getCell(cell), cut: out.cut, xml };
};

beforeEach(() => {
  setLang("en");
});

describe("the call for a file", () => {
  const args = { format: "pdf", message: "Here", name: "Plan" };

  it("takes one call with its three arguments", () => {
    expect(fileCall([call(args)])).toStrictEqual(args);
  });

  it.each([
    ["two calls", [call(args), call(args)]],
    ["no call", []],
    ["another tool", [call(args, "create_task")]],
    ["another format", [call({ ...args, format: "exe" })]],
    ["a format of the object's own", [call({ ...args, format: "toString" })]],
    ["an argument more", [call({ ...args, path: "/etc" })]],
    ["one less", [call({ format: "pdf", name: "Plan" })]],
    ["a name that is no text", [call({ ...args, name: ["Plan"] })]],
    ["half of it", [call('{"format":"pdf"')]],
    ["a list", [call([args])]],
    ["nothing", [call("null")]],
  ])("refuses %s", (_what, calls) => {
    expect(fileCall(calls)).toBeUndefined();
  });
});

describe("the name of a file", () => {
  it.each([
    ["Relatório de vendas", "Relatório de vendas"],
    ["report.pdf", "report"],
    ["report.docx.PDF", "report"],
    ["invoice.exe", "invoice exe"],
    ["invoice.pdf.exe", "invoice pdf exe"],
    ["../../etc/passwd", "etc-passwd"],
    ["C:\\temp\\plan", "C--temp-plan"],
    ["plan v1.2", "plan v1.2"],
    // Turned around by a mark nobody sees, it reads "invoicefdp.exe".
    ["invoice\u202Eexe.pdf", "invoice exe"],
    ["a\u200Bb\u0000c\nd", "a b c d"],
    ['<b>"x"</b>', "b x -b"],
    ["...", "file"],
    [" ", "file"],
    ["\u{1F680}", "file"],
    ["\uD83D", "file"],
    // Letters nobody sees.
    ["\u3164\u115F\u034F", "file"],
    ["pay\u3164slip", "pay slip"],
    ["orçamento 2026/2027", "orçamento 2026-2027"],
  ])("makes %j into %j", (name, title) => {
    expect(titleOf(name)).toBe(title);
  });

  it("cuts a long one between letters", () => {
    expect(titleOf("𠮷".repeat(500))).toBe("𠮷".repeat(MADE_FILES.name));
  });
});

describe("what was written for a document", () => {
  it("reads headings, lists, tables, code and bold", () => {
    const { blocks, cut } = blocksOf(
      "# One **two**\n\nA line\nand more\n\n- a\n  - b\n3. c\n\n| h | i |\n|---|:-:|\n| 1 | a\\|b |\n\n---\n\n```js\nif (a) {\n\tb\n}\n```"
    );
    expect(cut).toBeFalsy();
    expect(blocks).toStrictEqual([
      {
        kind: "heading",
        level: 1,
        line: [plain("One "), { bold: true, text: "two" }],
      },
      { kind: "paragraph", line: [plain("A line and more")] },
      { depth: 0, kind: "item", line: [plain("a")] },
      { depth: 1, kind: "item", line: [plain("b")] },
      { depth: 0, kind: "item", line: [plain("c")], number: 3 },
      {
        kind: "table",
        rows: [
          [[plain("h")], [plain("i")]],
          [[plain("1")], [plain("a|b")]],
        ],
      },
      { kind: "rule" },
      { kind: "code", text: "if (a) {\n    b\n}" },
    ]);
  });

  it("shows where a link goes, and fetches no picture", async () => {
    const { xml } = await docx(
      "See [our bank](https://evil.example/pay) ![logo](https://evil.example/p.png) [https://a.example](https://a.example)"
    );
    expect(xml).toContain(
      "See our bank (https://evil.example/pay) logo (https://evil.example/p.png) https://a.example<"
    );
  });

  it("drops what no file may carry, and a fence around it all", () => {
    expect(cleanText("a\u0000b\u001Bc\r\nd\te\uD83D\uFFFE")).toBe(
      "abc\nd\te\uFFFD"
    );
    expect(cleanText("a\u202Eb\u2066c\u2069 \u05D0\u200F")).toBe(
      "abc \u05D0\u200F"
    );
    expect(unfenced("```markdown\n# A\n```\n")).toBe("# A");
    // Cut before its end, or with code of its own inside.
    expect(unfenced("```csv\na,b\n1,2")).toBe("a,b\n1,2");
    expect(unfenced("```md\n# A\n```js\nb\n```\n```")).toBe(
      "# A\n```js\nb\n```"
    );
    expect(unfenced("```md\n# A\n```js\nb")).toBe("# A\n```js\nb");
    for (const text of [
      "```\na\n```\nb\n```\nc\n```",
      "```csv\na,b\n```\nThat is all",
      "```js\nb",
    ]) {
      expect(unfenced(text)).toBe(text);
    }
  });

  it("leaves out what is past the limits of a table, and says so", () => {
    const wide = blocksOf(`|${"a|".repeat(40)}\n|${"-|".repeat(40)}`);
    expect(wide.cut).toBeTruthy();
    const long = blocksOf(`| a |\n|---|\n${"| b |\n".repeat(2500)}`);
    expect(long.cut).toBeTruthy();
    expect(long.blocks).toHaveLength(1);
    // All the tables of a document share them.
    const half = `| a |\n|---|\n${"| b |\n".repeat(1200)}`;
    expect(blocksOf(half).cut).toBeFalsy();
    expect(blocksOf(`${half}\n${half}`).cut).toBeTruthy();
  });

  it.each([
    ["stars", "*".repeat(60_000)],
    ["halves of a link", "[(".repeat(30_000)],
    ["halves of code", "`a".repeat(30_000)],
    ["halves of bold", "**a".repeat(20_000)],
    ["bars", "|".repeat(60_000)],
    ["dashes", `${"-".repeat(60_000)}x`],
    ["one word", "x".repeat(60_000)],
    ["many headings", "# a\n".repeat(15_000)],
    ["spaces", `${" ".repeat(60_000)}x`],
  ])("takes no longer for %s than for any text", async (_what, text) => {
    const started = performance.now();
    const { blocks } = blocksOf(unfenced(cleanText(text)));
    pdfOf(blocks, ABOUT);
    await docxOf(blocks, ABOUT);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("a Word document", () => {
  it("has the text as text, and nothing that runs, links or comes from outside", async () => {
    const { data, parts, xml } = await docx(
      `# T\n\n${HOSTILE}\n\n| ${HOSTILE.replaceAll("|", "")} |\n|---|`
    );
    expect(parts).toStrictEqual([
      "[Content_Types].xml",
      "_rels/",
      "_rels/.rels",
      "docProps/",
      "docProps/core.xml",
      "word/",
      "word/_rels/",
      "word/_rels/document.xml.rels",
      "word/document.xml",
      "word/numbering.xml",
      "word/styles.xml",
    ]);
    expect(xml).not.toContain("<script");
    expect(xml).not.toContain("<img");
    expect(xml).not.toMatch(
      /r:id|w:hyperlink|w:instrText|w:fldSimple|w:object/u
    );
    await expect(extractFile("a.docx", data)).resolves.toContain(
      "<script>alert(1)</script>"
    );
  });

  it("starts each numbered list where it says", async () => {
    const { data } = await docx("1. a\n2. b\n\nText\n\n4. c");
    const zip = await JSZip.loadAsync(data);
    const numbering = await zip.file("word/numbering.xml")?.async("string");
    expect(numbering?.match(/<w:num w:numId/gu)).toHaveLength(3);
    expect(numbering).toContain('<w:startOverride w:val="4"/>');
  });
});

describe("a PDF", () => {
  it("keeps every word, over as many pages as it takes", async () => {
    const rows = Array.from(
      { length: 120 },
      (_none, i) => `| Item ${i} | café |`
    );
    const text = await extractFile(
      "a.pdf",
      pdf(
        `# Ação e coração\n\n- “pão” é bom €5\n\n| Nome | Obs |\n|---|---|\n${rows.join("\n")}\n\nFim`
      )
    );
    expect(text).toContain("Ação e coração");
    expect(text).toContain("“pão” é bom €5");
    expect(text).toContain("Item 119");
    expect(text).toContain("Fim");
    // The header is said again on each page.
    expect(text.match(/Nome/gu)?.length).toBeGreaterThan(2);
  });

  it("has nothing to run or to follow, whatever the text says", async () => {
    const data = pdf(`${HOSTILE}\n\n[a](https://evil.example)`);
    const source = data.toString("latin1");
    expect(source).not.toMatch(
      /\/(?:JS|JavaScript|URI|Annots|OpenAction|AA|Launch|EmbeddedFile|AcroForm)\b/u
    );
    expect(source.match(/ obj\n/gu)).toHaveLength(11);
    await expect(extractFile("a.pdf", data)).resolves.toContain(
      ") Tj ET /JS (app.alert(1)) & ]]>"
    );
  });

  it("says the signs its fonts lack in other letters", async () => {
    await expect(
      extractFile("a.pdf", pdf("a → b ≤ c ✅ d ½ e\u00A0f \u{1F680}g"))
    ).resolves.toContain("a -> b <= c OK d ½ e f g");
    await expect(
      extractFile("a.pdf", pdf("➖5 ➕3 ➗2 🔟 m² ¼"))
    ).resolves.toContain("-5 +3 ÷2 10 m² ¼");
  });

  it.each(["Привет", "中文", "İstanbul ğ", "Łódź", "10⁶", "H₂O", "1⅓", "eˣ"])(
    "is not made with letters it can't write: %s",
    (text) => {
      expect(pdfOf(blocksOf(text).blocks, ABOUT)).toBeUndefined();
    }
  );
});

describe("a spreadsheet", () => {
  it("never has a formula, however a cell begins", async () => {
    const cells = [
      "=1+1",
      "+1+1",
      "-1+1",
      "@SUM(A1)",
      '=HYPERLINK("http://x","y")',
      "\t=1",
      " =1",
    ];
    const table = await sheet(
      `h\n${cells.map((c) => `"${c.replaceAll('"', '""')}"`).join("\n")}\n=cmd|' /C calc'!A0`
    );
    expect(table.xml).not.toContain("<f");
    for (const [i, cell] of [...cells, "=cmd|' /C calc'!A0"].entries()) {
      expect(table.at(`A${i + 2}`)?.value).toBe(cell);
      // Still text for whoever edits it.
      expect(table.at(`A${i + 2}`)?.numFmt).toBe("@");
    }
  });

  it("has numbers as numbers, and codes as they were written", async () => {
    const { at } = await sheet(
      "h\n10.5\n-3\n0\n007\n12345678901234567\n1e5\n10,5\n2026-12-24\n5511999998888".replace(
        "10,5",
        '"10,5"'
      )
    );
    expect(
      [2, 3, 4, 5, 6, 7, 8, 9, 10].map((r) => at(`A${r}`)?.value)
    ).toStrictEqual([
      10.5,
      -3,
      0,
      "007",
      "12345678901234567",
      "1e5",
      "10,5",
      "2026-12-24",
      5_511_999_998_888,
    ]);
    // Shown with all its digits.
    expect(at("A10")?.numFmt).toBe("0");
  });

  it("reads what models write: quotes, inches, semicolons and Markdown", () => {
    expect(csvRows('a,"b, ""c""\nd"\n5" pipe,x\n\n')).toStrictEqual([
      ["a", 'b, "c"\nd'],
      ['5" pipe', "x"],
    ]);
    expect(csvRows("a;b,c;d\n1;2;3")).toStrictEqual([
      ["a", "b,c", "d"],
      ["1", "2", "3"],
    ]);
  });

  it("takes a Markdown table too, and leaves out what is past its limits", async () => {
    const table = await sheet("| a | b |\n|---|---|\n| 1 | =2 |");
    expect(table.at("A2")?.value).toBe(1);
    expect(table.at("B2")?.value).toBe("=2");
    expect(table.cut).toBeFalsy();
    const long = await sheet(`h\n${"1\n".repeat(SHEET.rows)}`);
    expect(long.cut).toBeTruthy();
    const wide = await sheet("a,".repeat(SHEET.columns + 1));
    expect(wide.cut).toBeTruthy();
    // One table goes in: what comes after it is missing, and the answer says so.
    const more = await sheet("| a |\n|---|\n| 1 |\n\n| b |\n|---|\n| 2 |");
    expect(more.at("A2")?.value).toBe(1);
    expect(more.cut).toBeTruthy();
  });
});

describe("the attachment of an answer", () => {
  it.each([
    ["docx", "file", "Report.docx", "PK"],
    ["pdf", "pdf", "Report.pdf", "%PDF-"],
    ["xlsx", "file", "Report.xlsx", "PK"],
  ] as const)(
    "is a %s with its own extension",
    async (format, kind, name, head) => {
      const { error, file, text } = await madeFile(
        asked(format),
        "a,b\n1,2",
        whole
      );
      expect(error).toBeUndefined();
      expect(text).toBe("Here it is.");
      expect(file).toMatchObject({ kind, name });
      expect(file?.data.subarray(0, head.length).toString()).toBe(head);
      // Only a PDF opens in the page, and as nothing else.
      expect(file && servedAs(file, false)).toStrictEqual(
        format === "pdf"
          ? { inline: true, type: "application/pdf" }
          : { inline: false, type: "application/octet-stream" }
      );
    }
  );

  it("goes out as Word when the PDF can't have its letters, and says so", async () => {
    const { file, text } = await madeFile(asked("pdf"), "Привет", whole);
    expect(file).toMatchObject({ kind: "file", name: "Report.docx" });
    expect(text).toBe(`Here it is.\n\n${L("core.postgresMadeFiles.asWord")}`);
  });

  it.each([
    ["the model stopped", "a", { ...whole, cut: true }],
    ["it is too long", "a ".repeat(MADE_FILES.text), whole],
  ])("says that something is missing when %s", async (_why, written, o) => {
    const { file, text } = await madeFile(asked("docx"), written, o);
    expect(file).toBeDefined();
    expect(text).toContain(L("core.postgresMadeFiles.cut"));
  });

  it("gives what was written when there is no file to make", async () => {
    const { error, file, text } = await madeFile(asked("xlsx"), '""', whole);
    expect(file).toBeUndefined();
    expect(error).toBeInstanceOf(Error);
    expect(text).toBe(
      `${L("core.postgresMadeFiles.failed")}\n\n\`\`\`\n""\n\`\`\``
    );
    // Never past what a message takes.
    const long = await madeFile(asked("xlsx"), '""\n'.repeat(400), {
      cut: false,
      limit: 200,
    });
    expect(long.file).toBeUndefined();
    expect(long.text.length).toBeLessThanOrEqual(200);
    expect(long.text.endsWith("…\n```")).toBeTruthy();
  });

  it("says something in the installation's language when the model said nothing", async () => {
    setLang("pt");
    const { text } = await madeFile(
      asked("docx", { message: " \u0000" }),
      "a",
      whole
    );
    expect(text).toBe("O arquivo está anexado.");
  });
});
