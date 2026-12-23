// What the server keeps on disk, opened to its own user again as it starts. A
// subscription's program runs as that user, and what holds it to its folders
// (src/core/engines/confined.ts) is a rule of paths, not of a file's mode: one
// that closed these files would keep the server from starting again.
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  readdirSync,
} from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";

const { R_OK, W_OK, X_OK } = constants;

function reopen(file: string, stat: Stats): void {
  const folder = stat.isDirectory();
  try {
    // oxlint-disable-next-line no-bitwise -- how Node takes them together
    accessSync(file, folder ? R_OK | W_OK | X_OK : R_OK | W_OK);
  } catch {
    // Another user's was not closed by ours, and is not ours to open.
    if (stat.uid === process.getuid?.()) {
      // A subscription's program is not writable, and must go on running: this
      // is also read by `server.js pair`, beside the server that runs it.
      const runs = Math.floor(stat.mode / 0o100) % 2 === 1;
      chmodSync(file, folder || runs ? 0o700 : 0o600);
    }
  }
}

export function ownAgain(file: string): void {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat === undefined || !(stat.isDirectory() || stat.isFile())) {
    return;
  }
  reopen(file, stat);
  if (!stat.isDirectory()) {
    return;
  }
  let names: string[] = [];
  try {
    names = readdirSync(file);
  } catch {
    // Not ours. The server says what it can't read where it needs it.
  }
  for (const name of names) {
    ownAgain(path.join(file, name));
  }
}
