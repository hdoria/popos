// Which files of its computer an agent may send with its answer
// (src/core/postgres/computer-attachments.ts). No database, no box.
import { describe, expect, it } from "vitest";

import {
  attachable,
  ComputerAttachments,
  TOO_BIG,
} from "../src/core/postgres/computer-attachments";
import { MESSAGE_ATTACHMENTS } from "../src/shared/message-attachments";
import {
  MAIN,
  officeFile,
  relsOf,
  typesOf,
  zipOf,
} from "./helpers/office-file";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x10]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14]);
const PDF = Buffer.from("%PDF-1.7\n");
const TEXT = Buffer.from("a,b\n1,2\n");
const EXCEL = "application/vnd.ms-excel";
const MICROSOFT = "http://schemas.microsoft.com/office";
const OPEN =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const many = (size: number): Buffer => Buffer.alloc(size, "a");

describe("a file an agent may send", () => {
  it.each([
    ["chart.png", PNG, "image", "chart.png"],
    // What it is, whatever it was called.
    ["chart.exe", PNG, "image", "chart.png"],
    ["Relatório de março.pdf", PDF, "pdf", "Relatório de março.pdf"],
    ["sums.csv", TEXT, "csv", "sums.csv"],
    ["notes.md", TEXT, "text", "notes.md"],
  ])("is %s", (name, data, kind, kept) => {
    expect(attachable(name, data)).toMatchObject({ data, kind, name: kept });
  });

  it.each([
    ["sales.xlsx", MAIN.xlsx],
    ["Plan.DOCX", MAIN.docx],
    ["talk.pptx", MAIN.pptx],
  ])("is an office file, %s", async (name, type) => {
    const data = await officeFile([type]);
    expect(attachable(name, data)).toMatchObject({ data, kind: "file", name });
  });

  it("is an office file with what is common in one", async () => {
    const data = await officeFile(
      [
        "application/xml",
        "application/x-fontdata",
        "application/vnd.openxmlformats-package.relationships+xml",
        "image/PNG",
        "application/vnd.ms-office.chartstyle+xml",
        "application/vnd.ms-word.stylesWithEffects+xml",
        MAIN.docx,
      ],
      {
        "_rels/.rels": relsOf(`${OPEN}officeDocument`),
        "word/_rels/document.xml.rels": relsOf(
          `${OPEN}hyperlink`,
          `${OPEN}image`,
          `${OPEN}package`,
          `${MICROSOFT}/2007/relationships/stylesWithEffects`,
          `${MICROSOFT}/2011/relationships/chartStyle`
        ).replace('Target="x0"', 'Target="https://example.com/?a=1&amp;b=2"'),
      }
    );
    expect(attachable("plan.docx", data)).toMatchObject({ kind: "file" });
  });

  it.each([
    ["another program's", [MAIN.docx]],
    [
      "with macros under another name",
      [`${EXCEL}.sheet.macroEnabled.main+xml`],
    ],
    ["with macros", [MAIN.xlsx, "application/vnd.ms-office.vbaProject"]],
    ["with macros of before", [MAIN.xlsx, `${EXCEL}.macrosheet+xml`]],
    ["with a control", [MAIN.xlsx, "application/vnd.ms-office.activeX+xml"]],
    [
      "with another program's object",
      [MAIN.xlsx, "application/vnd.openxmlformats-officedocument.oleObject"],
    ],
    // A letter written as its number.
    ["in disguise", [MAIN.xlsx, "application/xm&#108;"]],
    ["with a page", [MAIN.xlsx, "text/html"]],
  ])("is never a sheet %s", async (_what, types) => {
    expect(attachable("sales.xlsx", await officeFile(types))).toBeUndefined();
  });

  it.each([
    ["macros", relsOf(`${MICROSOFT}/2006/relationships/vbaProject`)],
    [
      "macros of before",
      relsOf(`${MICROSOFT}/2006/relationships/xlMacrosheet`),
    ],
    ["another program's object", relsOf(`${OPEN}oleObject`)],
    ["a control", relsOf(`${OPEN}control`)],
    ["a template from elsewhere", relsOf(`${OPEN}attachedTemplate`)],
    ["what is after a good one", relsOf(`${OPEN}image`, "urn:other")],
    [
      "macros between other quotes",
      relsOf(`${MICROSOFT}/2006/relationships/vbaProject`)
        .replaceAll('"', "'")
        .replace("Type=", "Type = "),
    ],
    [
      "macros in a name of its own",
      `<!DOCTYPE x [<!ENTITY v "vba">]>${relsOf(`${OPEN}image`)}`,
    ],
    ["what is in another alphabet", relsOf().replace(/UTF-8/u, "UTF-7")],
    ["what is written in two bytes a letter", `${relsOf()}\0`],
  ])("is never a sheet tied to %s", async (_what, rels) => {
    const data = await officeFile([MAIN.xlsx], {
      "xl/_rels/workbook.xml.RELS": rels,
    });
    expect(attachable("sales.xlsx", data)).toBeUndefined();
  });

  it("is never a sheet that says twice what it is", async () => {
    const data = await officeFile([MAIN.xlsx], {
      "[content_types].xml": typesOf([MAIN.xlsx]),
    });
    expect(attachable("sales.xlsx", data)).toBeUndefined();
  });

  it("is never a sheet with a part under a password", async () => {
    const data = await officeFile([MAIN.xlsx], { "xl/a.xml": "a" });
    expect(attachable("sales.xlsx", data)).toBeDefined();
    // The mark is in the last entry of the list at the end of the archive.
    const entry = data.lastIndexOf(Buffer.from("PK\u0001\u0002"));
    data.writeUInt16LE(data.readUInt16LE(entry + 8) + 1, entry + 8);
    expect(attachable("sales.xlsx", data)).toBeUndefined();
  });

  it.each([
    ["what it is", "[Content_Types].xml", typesOf([MAIN.xlsx]), 1],
    ["what it is tied to", "xl/_rels/workbook.xml.rels", relsOf(), 16],
  ])(
    "is never a sheet that says %s in more than is read",
    async (_what, part, text, mb) => {
      const most = mb * 1024 * 1024;
      const padded = async (size: number) =>
        await officeFile([MAIN.xlsx], { [part]: text.padEnd(size, " ") });
      const small = await padded(most);
      // It takes little to say it all the same.
      expect(small.length).toBeLessThan(most / 100);
      expect(attachable("sales.xlsx", small)).toBeDefined();
      expect(attachable("sales.xlsx", await padded(most + 1))).toBeUndefined();
    }
  );

  it("is never a sheet whose parts are together tied to more than is read", async () => {
    const rels = relsOf().padEnd(8 * 1024 * 1024, " ");
    const parts = { "a.rels": rels, "b.rels": rels };
    const both = await officeFile([MAIN.xlsx], parts);
    expect(attachable("sales.xlsx", both)).toBeDefined();
    const more = await officeFile([MAIN.xlsx], { ...parts, "c.rels": " " });
    expect(attachable("sales.xlsx", more)).toBeUndefined();
  });

  it.each([
    ["an archive", async () => await zipOf({ "run.exe": "MZ" })],
    ["only the start of one", async () => await Promise.resolve(ZIP)],
  ])("is never a sheet that is %s", async (_what, make) => {
    expect(attachable("sales.xlsx", await make())).toBeUndefined();
  });

  it.each([
    ["the start of a file's", `${"\u{20BB7}".repeat(100)}.json`, TEXT],
    ["the end of a picture's", `a${"\u{20BB7}".repeat(60)}.png`, PNG],
  ])("keeps no half of a letter at %s name", (_where, name, data) => {
    const file = attachable(name, data);
    expect(file?.name).toContain("\u{20BB7}");
    expect(file?.name).not.toMatch(/\p{Surrogate}/u);
  });

  it.each([
    ["page.html", TEXT],
    ["drawing.svg", Buffer.from("<svg/>")],
    ["run.sh", TEXT],
    ["app.exe", Buffer.from("MZ")],
    // It would be saved, and opened, as a program.
    ["invoice.exe", PDF],
    ["invoice.pdf.exe", ZIP],
    ["macros.xlsm", ZIP],
    ["everything.zip", ZIP],
    ["sales.xlsx", TEXT],
    ["binary.csv", Buffer.from([0, 1, 2])],
    ["none", TEXT],
  ])("is never %s", (name, data) => {
    expect(attachable(name, data)).toBeUndefined();
  });
});

describe("the files of one answer", () => {
  it("are as many as a message carries, and one more only in place of another", () => {
    const all = new ComputerAttachments();
    for (let n = 0; n < MESSAGE_ATTACHMENTS.count; n += 1) {
      expect(all.room()).toBe(MESSAGE_ATTACHMENTS.bytes);
      all.add(`/work/${n}.csv`, TEXT);
    }
    expect(all.room()).toContain("at most 6 files");
    all.drop("/work/0.csv");
    expect(all.room()).toBe(MESSAGE_ATTACHMENTS.bytes);
  });

  it("have together what a message carries", () => {
    const { bytes, total } = MESSAGE_ATTACHMENTS;
    const all = new ComputerAttachments();
    all.add("/work/a.txt", many(bytes));
    all.add("/work/b.txt", many(bytes - 10));
    expect(all.room()).toBe(10);
    all.drop("/work/b.txt");
    all.add("/work/b.txt", many(bytes));
    expect(total).toBe(bytes * 2);
    expect(all.room()).toBe(TOO_BIG);
  });

  it("have each a name of its own, and something in it", () => {
    const all = new ComputerAttachments();
    expect(all.add("/work/a/x.csv", TEXT)).toStrictEqual({ name: "x.csv" });
    expect(all.add("/work/b/x.csv", TEXT)).toContain("has this name");
    expect(all.add("/work/y.csv", Buffer.alloc(0))).toBe("It is empty.");
    expect(all.files.map(({ name }) => name)).toStrictEqual(["x.csv"]);
  });
});
