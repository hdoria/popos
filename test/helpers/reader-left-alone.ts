// A server that is ended in the middle of a reading, and the reader it leaves: this file is both. What is read has for a
// name where the reader writes which process it is, and one in ".busy" never lets go of its thread.
import { writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";

import { documentReader } from "../../src/server/document-reader";
import { READER_LIMITS, readOne } from "../../src/server/reader-process";

const MINUTE = 60_000;
const name = process.argv[2] ?? "";

const nameIn = (request: unknown): string =>
  typeof request === "object" && request !== null && "name" in request
    ? String(request.name)
    : "";

// Only a reader is asked anything.
if (process.send === undefined) {
  await documentReader(import.meta.filename, MINUTE)(name, Buffer.from("a"));
} else {
  process.once("message", (request) => {
    const asked = nameIn(request);
    const busy = asked.endsWith(".busy");
    void readOne(
      async () => {
        writeFileSync(asked, String(process.pid));
        if (busy) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        await wait(MINUTE);
      },
      // Sooner than any reader has it, for a test to see it come.
      busy ? 5000 : READER_LIMITS.ms
    );
    // Said again, now that the reading listens.
    process.emit("message", request, undefined);
  });
}
