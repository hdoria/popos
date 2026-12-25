// Which files of its computer an agent may send with its answer
// (src/core/postgres/computer-attachments.ts). No database, no box.
import { describe, expect, it } from "vitest";

import {
  attachable,
  ComputerAttachments,
  TOO_BIG,
} from "../src/core/postgres/computer-attachments";
import { MESSAGE_ATTACHMENTS } from "../src/shared/message-attachments";
import { MAIN, officeFile, zipOf } from "./helpers/office-file";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x10]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14]);
const PDF = Buffer.from("%PDF-1.7\n");
const TEXT = Buffer.from("a,b\n1,2\n");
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

  it.each([
    ["another program's", async () => await officeFile([MAIN.docx])],
    [
      "one with macros under another name",
      async () =>
        await officeFile([
          "application/vnd.ms-excel.sheet.macroEnabled.main+xml",
        ]),
    ],
    [
      "one that says it has macros",
      async () =>
        await officeFile([MAIN.xlsx, "application/vnd.ms-office.vbaProject"]),
    ],
    [
      "one that says so in disguise",
      async () =>
        await officeFile([
          MAIN.xlsx,
          "application/vnd.ms-office.vb&#97;Project",
        ]),
    ],
    [
      "one that has them and doesn't say so",
      async () => await officeFile([MAIN.xlsx], { "xl/vbaProject.bin": "x" }),
    ],
    ["an archive", async () => await zipOf({ "run.exe": "MZ" })],
    ["only the start of one", async () => await Promise.resolve(ZIP)],
  ])("is never a sheet that is %s", async (_what, make) => {
    expect(attachable("sales.xlsx", await make())).toBeUndefined();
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
  it("are as many as a message carries, and one more only in place of its own", () => {
    const all = new ComputerAttachments();
    for (let n = 0; n < MESSAGE_ATTACHMENTS.count; n += 1) {
      expect(all.room(`/work/${n}.csv`)).toBe(MESSAGE_ATTACHMENTS.bytes);
      all.add(`/work/${n}.csv`, TEXT);
    }
    expect(all.room("/work/more.csv")).toContain("at most 6 files");
    expect(all.room("/work/0.csv")).toBe(MESSAGE_ATTACHMENTS.bytes);
  });

  it("have together what a message carries", () => {
    const { bytes, total } = MESSAGE_ATTACHMENTS;
    const all = new ComputerAttachments();
    all.add("/work/a.txt", many(bytes));
    all.add("/work/b.txt", many(bytes - 10));
    expect(all.room("/work/c.txt")).toBe(10);
    all.add("/work/b.txt", many(bytes));
    expect(total).toBe(bytes * 2);
    expect(all.room("/work/c.txt")).toBe(TOO_BIG);
  });

  it("have each a name of its own, and something in it", () => {
    const all = new ComputerAttachments();
    expect(all.add("/work/a/x.csv", TEXT)).toStrictEqual({ name: "x.csv" });
    expect(all.add("/work/b/x.csv", TEXT)).toContain("has this name");
    expect(all.add("/work/y.csv", Buffer.alloc(0))).toBe("It is empty.");
    expect(all.files.map(({ name }) => name)).toStrictEqual(["x.csv"]);
  });
});
