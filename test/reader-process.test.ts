// A page or a file that takes all the memory its reader has ends the reader and never the server, here this very process:
// with the reader on a thread of it, the page below ended the run. The readers are the real ones, built as the server's.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

import { build } from "vite";
import { beforeAll, expect, test } from "vitest";

import { documentReader, linkReader } from "../src/server/document-reader";
import { READER_LIMITS } from "../src/server/reader-process";
import { ANY_DESTINATION } from "../src/shared/destinations";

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
// almost no room in the file.
function pdf(words: string, opened = 0): Buffer {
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
  const parts = [Buffer.from("%PDF-1.4\n")];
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
    await expect(
      read("https://example.com/hoard", ANY_DESTINATION)
    ).resolves.toBeUndefined();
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
