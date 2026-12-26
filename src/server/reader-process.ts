// The other end of document-reader.ts: a process that does one reading, says what came of it and ends. What it reads is
// anybody's, and may take all the memory there is: a page of nothing but "<", or a PDF of 1 MB that opens into
// gigabytes. V8 bounds only its own part, and when that runs out it ends the whole process, whatever thread it was. So
// here nothing but this reading is lost.
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";

export const READER_LIMITS = {
  // What V8 may hold.
  heapMb: 192,
  // Each half of where it puts what is new. Left to V8 it grows with the reading, and a sheet of 40 thousand lines took
  // some 70 MB more for nothing.
  youngMb: 4,
  // All the process may hold, with what is outside V8. The app on a person's computer reads two at once and a server one
  // at a time (document-reader.ts), which leaves the server more than half of what its container has
  // (deploy/compose.yaml).
  memoryMb: 384,
  // The same while it downloads a page and until it is told to open it: on a server it is then beside the one whose turn
  // it is. The largest page takes some 145 MB in pieces of 100 bytes or more. One of over 10 MB in smaller pieces may
  // take 170, as a site did that sent a byte at a time with 16 KB of nothing around each, and is then ended.
  downloadMb: 160,
  // Longer than whoever asked ever waits, for a server that ended without a word.
  ms: 60_000,
} as const;

// What a page's reader says once it has the page, and what it is told when its
// turn comes to open it (document-reader.ts).
export const FETCHED = "fetched";
export const OPEN = "open";

// On a thread of its own, since opening a file keeps the main one busy from beginning to end. `most`: shared, so what is
// allowed now counts at its next look, whatever either thread is doing.
const WATCH = `
const { workerData } = require("node:worker_threads");
const end = Date.now() + workerData.ms;
setInterval(() => {
  const most = Atomics.load(workerData.most, 0) * 1024 * 1024;
  if (process.memoryUsage.rss() > most || Date.now() > end) {
    process.kill(process.pid, "SIGKILL");
  }
}, 10);
`;

// Resolves when the page this process downloaded may be opened.
const turn = async (): Promise<void> => {
  // oxlint-disable-next-line promise/avoid-new -- what the server says comes as an event
  const told = new Promise<void>((resolve) => {
    process.once("message", () => {
      resolve();
    });
  });
  process.send?.(FETCHED);
  await told;
};

const isLink = (request: unknown): boolean =>
  typeof request === "object" && request !== null && "url" in request;

export async function readOne(
  read: (request: unknown, turn: () => Promise<void>) => Promise<unknown>,
  ms: number = READER_LIMITS.ms
): Promise<void> {
  // oxlint-disable-next-line promise/avoid-new -- what the server asks comes as an event
  const asked = new Promise<unknown>((resolve) => {
    process.once("message", resolve);
  });
  // Nobody waits any more.
  process.once("disconnect", () => process.exit());
  // On Linux, when the memory of the container ends first, this is what goes, and not the server.
  await writeFile("/proc/self/oom_score_adj", "1000").catch(() => null);
  const most = new Int32Array(new SharedArrayBuffer(4));
  const allow = (mb: number): void => {
    Atomics.store(most, 0, mb);
  };
  allow(READER_LIMITS.memoryMb);
  const watch = new Worker(WATCH, { eval: true, workerData: { most, ms } });
  await once(watch, "online");
  const request = await asked;
  if (isLink(request)) {
    allow(READER_LIMITS.downloadMb);
  }
  let said: unknown;
  try {
    said = await read(request, async () => {
      await turn();
      allow(READER_LIMITS.memoryMb);
    });
  } catch {
    // Why stays here: the words may be the page's, or a private address.
  }
  // Whoever asked ends this process once it has the answer.
  process.send?.(said ?? null);
}
