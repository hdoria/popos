// Asks for a reading when there is no file left to open, so no reader can start. Prints what came of it, if this
// process, in the server's place, is still there to say it.
import { closeSync, openSync } from "node:fs";

import { documentReader } from "../../src/server/document-reader";

const { filename } = import.meta;
const held: number[] = [];
try {
  for (;;) {
    held.push(openSync(filename, "r"));
  }
} catch {
  // None left.
}
const said = await documentReader(filename)("a.pdf", Buffer.from("a"));
for (const file of held) {
  closeSync(file);
}
process.stdout.write(JSON.stringify({ said }));
