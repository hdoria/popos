// A page or a file that takes all the memory its reader has ends the reader and never the server, here this very process:
// with the reader on a thread of it, the page below ended the run. The readers are the real ones, built as the server's.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { deflateSync } from "node:zlib";

import ExcelJS from "exceljs";
import { build } from "vite";
import { beforeAll, expect, test, vi } from "vitest";

import { documentReader, linkReader } from "../src/server/document-reader";
import { READER_LIMITS } from "../src/server/reader-process";
import { ANY_DESTINATION } from "../src/shared/destinations";
import { MAX_WIKI_FILE } from "../src/shared/rpc-shapes";

const ROOT = path.join(import.meta.dirname, "..");
const MINUTE = 60_000;
let dir = "";

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "reader-"));
  await build({
    build: {
      emptyOutDir: false,
      minify: false,
      outDir: dir,
      rolldownOptions: {
        input: {
          alone: path.join(ROOT, "test/helpers/reader-left-alone.ts"),
          files: path.join(ROOT, "src/server/read-document.ts"),
          full: path.join(ROOT, "test/helpers/reader-out-of-files.ts"),
          pages: path.join(ROOT, "test/helpers/reader-of-pages.ts"),
        },
        output: { entryFileNames: "[name].mjs" },
      },
      ssr: true,
      target: "node24",
    },
    configFile: false,
    logLevel: "error",
    root: ROOT,
    ssr: { noExternal: true },
  });
}, MINUTE);

// One page that says `words`, after `opened` bytes of nothing: every two bytes make 128, and the ones that repeat take
// almost no room in the file. `beside`: how much the file has besides the page, which nobody reads.
function pdf(words: string, opened = 0, beside = 0): Buffer {
  const said = Buffer.from(`BT /F1 12 Tf 20 100 Td (${words}) Tj ET`);
  const packed = deflateSync(
    Buffer.concat([
      Buffer.alloc(opened / 64, Buffer.from([129, 32])),
      // As it is, up to 128 bytes, and the end.
      Buffer.from([said.length - 1]),
      said,
      Buffer.from([128]),
    ])
  );
  const filter = "[/FlateDecode /RunLengthDecode]";
  const objects = [
    Buffer.from("<</Type/Catalog/Pages 2 0 R>>"),
    Buffer.from("<</Type/Pages/Kids[3 0 R]/Count 1>>"),
    Buffer.from(
      "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>"
    ),
    Buffer.concat([
      Buffer.from(`<</Length ${packed.length}/Filter ${filter}>>\nstream\n`),
      packed,
      Buffer.from("\nendstream"),
    ]),
    Buffer.from("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"),
  ];
  const parts = [
    Buffer.from("%PDF-1.4\n%"),
    Buffer.alloc(beside, "a"),
    Buffer.from("\n"),
  ];
  const length = (): number =>
    parts.reduce((sum, part) => sum + part.length, 0);
  const at: string[] = [];
  for (const [i, object] of objects.entries()) {
    at.push(`${String(length()).padStart(10, "0")} 00000 n \n`);
    parts.push(
      Buffer.from(`${i + 1} 0 obj\n`),
      object,
      Buffer.from("\nendobj\n")
    );
  }
  const size = objects.length + 1;
  parts.push(
    Buffer.from(
      `xref\n0 ${size}\n0000000000 65535 f \n${at.join("")}trailer\n<</Size ${size}/Root 1 0 R>>\nstartxref\n${length()}\n%%EOF`
    )
  );
  return Buffer.concat(parts);
}

test(
  "outlives a page that takes all the memory its reader has, and reads the next one",
  async () => {
    const read = linkReader(path.join(dir, "pages.mjs"), MINUTE);
    const signs = async (n: number) =>
      await read(`https://example.com/signs?n=${n}`, ANY_DESTINATION);
    await expect(
      Promise.all([signs(1_000_000), signs(3_000_000)])
    ).resolves.toStrictEqual([undefined, undefined]);
    // More than a page may weigh isn't even looked at.
    await expect(signs(6_000_000)).resolves.toBeUndefined();
    await expect(
      read("https://example.com/", ANY_DESTINATION)
    ).resolves.toMatchObject({ title: "Notes" });
  },
  2 * MINUTE
);

test(
  "ends a reader that holds too much outside V8, which bounds only its own part",
  async () => {
    const read = linkReader(path.join(dir, "pages.mjs"), MINUTE);
    // Once it is opened: what it may hold before is less.
    const most = READER_LIMITS.memoryMb * 1.25;
    await expect(
      read(`https://example.com/?opened=${most}`, ANY_DESTINATION)
    ).resolves.toBeUndefined();
  },
  2 * MINUTE
);

// Over what a reader may hold while it downloads, and well under what it may once it opens the page.
const BETWEEN = 200;

test.each([
  {
    said: undefined,
    what: "ends it before the page is opened",
    when: "downloaded",
  },
  { said: "Notes", what: "is all right once it is opened", when: "opened" },
])(
  "what takes a reader over its limit for a download $what",
  async ({ said, when }) => {
    expect(BETWEEN).toBeGreaterThan(READER_LIMITS.downloadMb);
    expect(BETWEEN).toBeLessThan(READER_LIMITS.memoryMb - 100);
    const read = linkReader(path.join(dir, "pages.mjs"), MINUTE);
    const page = await read(
      `https://example.com/?${when}=${BETWEEN}`,
      ANY_DESTINATION
    );
    expect(page && "title" in page ? page.title : undefined).toBe(said);
  },
  2 * MINUTE
);

// In pieces of 1 KB, which take more than the same page in large ones.
test(
  "the largest page there may be is downloaded within that limit",
  async () => {
    const words = "Twenty letters or more of notes";
    const more = pdf(words, 0, MAX_WIKI_FILE).length - MAX_WIKI_FILE;
    const whole = pdf(words, 0, MAX_WIKI_FILE - more);
    expect(whole).toHaveLength(MAX_WIKI_FILE);
    const site = createServer((_, response) => {
      response.writeHead(200, { "content-type": "application/pdf" });
      const pieces = Array.from({ length: whole.length / 1024 }, (__, n) =>
        whole.subarray(n * 1024, (n + 1) * 1024)
      );
      Readable.from(pieces).pipe(response);
    });
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    try {
      const at = site.address();
      const port = typeof at === "object" ? at?.port : undefined;
      const read = linkReader(path.join(dir, "pages.mjs"), MINUTE);
      const page = await read(`http://127.0.0.1:${port}/`, ANY_DESTINATION);
      expect(page && "text" in page ? page.text : "").toContain(words);
    } finally {
      site.close();
    }
  },
  2 * MINUTE
);

test(
  "outlives a small PDF that opens into gigabytes, and reads the next one",
  async () => {
    const read = documentReader(path.join(dir, "files.mjs"), MINUTE);
    const words = "Twenty letters or more of notes";
    const mb = 1024 * 1024;
    const bomb = pdf(words, 4 * READER_LIMITS.memoryMb * mb);
    expect(bomb.length).toBeLessThan(100_000);
    await expect(read("bomb.pdf", bomb)).resolves.toBe("");
    // The same words, found when there is room for what comes before them.
    await expect(read("notes.pdf", pdf(words, 16 * mb))).resolves.toContain(
      words
    );
  },
  2 * MINUTE
);

// As many as a company's own sheets have, with days, money and percentages, which each took memory outside V8.
test(
  "reads a sheet of 40 thousand rows",
  async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet("Sales");
    sheet.columns = [
      {},
      { style: { numFmt: "yyyy-mm-dd" } },
      { style: { numFmt: '"R$" #,##0.00' } },
      { style: { numFmt: "0.0%" } },
    ];
    const first = Date.UTC(2026, 0, 1);
    for (let n = 1; n <= 40_000; n += 1) {
      const day = new Date(first + (n % 365) * 86_400_000);
      sheet.addRow([n, day, n * 1.5, 0.125, `Client ${n}`, "Paid", n % 7, n]);
    }
    const data = Buffer.from(await book.xlsx.writeBuffer());
    const read = documentReader(path.join(dir, "files.mjs"), MINUTE);
    await expect(read("sales.xlsx", data)).resolves.toMatch(
      /^## Sales\n\n\| 1 \| 02\/01\/2026 \| R\$ 1,50 \| 12,5% \| Client 1 \|/u
    );
  },
  2 * MINUTE
);

const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test.each([
  ["one that waits, at once", "waits"],
  ["one with its thread taken, when its time is up", "read.busy"],
])(
  "leaves no reader behind when the server is ended: %s",
  async (_, name) => {
    const said = path.join(mkdtempSync(path.join(tmpdir(), "left-")), name);
    const server = spawn(process.execPath, [`${dir}/alone.mjs`, said], {
      stdio: "ignore",
    });
    await vi.waitUntil(
      () => existsSync(said) && readFileSync(said, "utf-8") !== "",
      { timeout: 20_000 }
    );
    const reader = Number(readFileSync(said, "utf-8"));
    try {
      expect(isAlive(reader)).toBeTruthy();
      server.kill("SIGKILL");
      await vi.waitUntil(() => !isAlive(reader), { timeout: 20_000 });
    } finally {
      if (isAlive(reader)) {
        process.kill(reader, "SIGKILL");
      }
    }
  },
  MINUTE
);

// Windows has no such limit, nor groups of processes a signal goes to.
test.skipIf(process.platform === "win32")(
  "outlives having no file left to start a reader with",
  async () => {
    const server = spawn(
      "/bin/sh",
      [
        "-c",
        'ulimit -n 64; exec "$0" "$1"',
        process.execPath,
        `${dir}/full.mjs`,
      ],
      // In a group of its own: what it sends to all of it must not end this run.
      { detached: true, stdio: ["ignore", "pipe", "inherit"] }
    );
    let said = "";
    server.stdout.on("data", (piece: Buffer) => {
      said += piece.toString();
    });
    await expect(once(server, "close")).resolves.toStrictEqual([0, null]);
    expect(said).toBe('{"said":""}');
  },
  MINUTE
);
