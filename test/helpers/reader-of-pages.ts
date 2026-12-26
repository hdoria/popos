// A reader like src/server/read-document.ts whose site is the test's: the address says what the page holds, and nothing
// leaves the machine. One with a port is a site of the test's own, on this machine, and is really downloaded.
import { safeFetch } from "../../src/core/safe-fetch";
import { extractPublicPage } from "../../src/core/wiki-extract";
import { READER_LIMITS, readOne } from "../../src/server/reader-process";

// More than a reader may hold, all of it outside V8, and for longer than the reader is left with it.
function hoard(): void {
  const piece = 32 * 1024 * 1024;
  const most = READER_LIMITS.memoryMb * 1024 * 1024 * 1.25;
  const kept = Array.from({ length: most / piece }, () =>
    Buffer.alloc(piece, 1)
  );
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
  kept.length = 0;
}

const site = (address: string): string => {
  const { pathname, searchParams } = new URL(address);
  if (pathname === "/hoard") {
    hoard();
  }
  return pathname === "/signs"
    ? "<".repeat(Number(searchParams.get("n")))
    : `<html><head><title>Notes</title></head><body><p>${"A page like any other. ".repeat(20)}</p></body></html>`;
};

const addressIn = (request: unknown): string =>
  typeof request === "object" && request !== null && "url" in request
    ? String(request.url)
    : "";

// What the address says to hold for a moment, all of it outside V8, `when` the page is downloaded or opened.
function hold(address: string, when: string): void {
  const piece = 8 * 1024 * 1024;
  const most = Number(new URL(address).searchParams.get(when) ?? 0);
  const kept = Array.from({ length: (most * 1024 * 1024) / piece }, () =>
    Buffer.alloc(piece, 1)
  );
  if (kept.length > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  kept.length = 0;
}

const here = safeFetch({ blocked: () => false });

void readOne(async (request, turn) => {
  const address = addressIn(request);
  return await extractPublicPage(
    address,
    async (url, init) =>
      new URL(url).port === ""
        ? new Response(site(url), { headers: { "content-type": "text/html" } })
        : await here(url, init),
    async () => {
      hold(address, "downloaded");
      await turn();
      hold(address, "opened");
    }
  );
});
