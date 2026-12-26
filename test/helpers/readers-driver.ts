// Runs inside the server's container for test/plan-confined-docker.test.ts, in the server's place, and again as each reader it
// starts: more than may read at once, all of them taking most of the memory they may. Prints what the readings came to.
import { documentReader, linkReader } from "../../src/server/document-reader";
import { READER_LIMITS, readOne } from "../../src/server/reader-process";
import { ANY_DESTINATION } from "../../src/shared/destinations";

const PIECE = 16 * 1024 * 1024;

// Less than ends one by its own count.
const hoard = (): string => {
  const most = READER_LIMITS.memoryMb * 1024 * 1024 * 0.7;
  const kept = Array.from({ length: Math.floor(most / PIECE) }, () =>
    Buffer.alloc(PIECE, 1)
  );
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
  return `kept ${kept.length}`;
};

// Only a reader is asked anything.
if (process.send === undefined) {
  const { filename } = import.meta;
  const link = linkReader(filename);
  const file = documentReader(filename);
  const readings = await Promise.all([
    link("https://example.com/a", ANY_DESTINATION),
    link("https://example.com/b", ANY_DESTINATION),
    file("a.pdf", Buffer.from("a")),
    file("b.pdf", Buffer.from("b")),
  ]);
  const after = await file("small.pdf", Buffer.from("small"));
  const lost = readings.some((r) => r === undefined || r === "");
  process.stdout.write(`${JSON.stringify({ after, lost })}\n`);
} else {
  await readOne(async (request, turn) => {
    const asked = JSON.stringify(request);
    if (asked.includes("url")) {
      // A page may take that much only once it is opened.
      await turn();
    }
    const said = asked.includes("small.pdf") ? "read" : hoard();
    return await Promise.resolve(
      asked.includes("url") ? { text: said, title: "Kept" } : said
    );
  });
}
