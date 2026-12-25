// What the server still reads of a request it already answered, when the answer
// went out before all of it came (src/server/early-answer.ts): enough for who
// sent it to hear the answer and go on with the same connection, and no more.
import { once } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { Socket } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EarlyAnswers } from "../src/server/early-answer";
import { sender, until } from "./helpers/slow-sender";

const KB = 1024;
const MB = 1024 * KB;
const ANYONE = 256 * KB;
const KNOWN = 64 * MB;
// What one read of the connection may bring past a limit, and the headers.
const SLACK = 128 * KB;
const NEXT = "GET /refused HTTP/1.1\r\nhost: x\r\n\r\n";

let server: Server;
let port = 0;
// The connection of whoever asked last, and what lets the slow answer end.
let asked: Socket | undefined;
let finish: (() => void) | undefined;

beforeEach(async () => {
  asked = undefined;
  finish = undefined;
  server = createServer((req, res) => {
    if (req.url === "/known") {
      early.known(req);
      res.writeHead(410).end();
    } else if (req.url === "/later") {
      // Once more of it came than is held of what nobody reads yet.
      const held = setInterval(() => {
        if (req.readableLength >= req.readableHighWaterMark) {
          clearInterval(held);
          res.writeHead(401).end();
        }
      }, 5);
    } else if (req.url === "/left") {
      void (async () => {
        let pieces = 0;
        for await (const _piece of req) {
          pieces += 1;
          if (pieces > 1) {
            break;
          }
        }
        res.writeHead(400).end();
      })();
    } else if (req.url === "/paused") {
      req.pause();
      res.writeHead(403).end();
    } else if (req.url === "/slow") {
      res.write("begun, ");
      finish = () => {
        res.end("done");
      };
    } else if (req.url === "/taken") {
      let size = 0;
      req.on("data", (piece: Buffer) => {
        size += piece.length;
      });
      req.on("end", () => {
        res.end(`took ${size}`);
      });
    } else {
      res.writeHead(403).end();
    }
  });
  server.on("connection", (socket: Socket) => {
    asked = socket;
  });
  const early = new EarlyAnswers(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const at = server.address();
  port = at !== null && typeof at === "object" ? at.port : 0;
});
afterEach(() => {
  vi.useRealTimers();
  server.closeAllConnections();
  server.close();
});

// How many times it was answered with this status.
const times = (heard: string, status: number): number =>
  heard.split(`HTTP/1.1 ${status} `).length - 1;

describe("a request answered before all of it came", () => {
  it("is read a little further, and cut when it goes on", async () => {
    const { answered, flood } = await sender(port, 8 * MB, "/refused");
    await expect(answered()).resolves.toMatch(/^HTTP\/1\.1 403 /u);
    await flood();
    expect(asked?.bytesRead).toBeGreaterThan(ANYONE);
    expect(asked?.bytesRead).toBeLessThan(ANYONE + SLACK);
  });

  it("is cut as well when a part had come before its answer", async () => {
    const { answered, flood, socket } = await sender(port, 8 * MB, "/later");
    // Less than is still read, or the answer could be lost with the connection.
    socket.write(Buffer.alloc(128 * KB));
    await expect(answered()).resolves.toMatch(/^HTTP\/1\.1 401 /u);
    await flood();
    expect(asked?.bytesRead).toBeLessThan(ANYONE + 2 * SLACK);
  });

  it("is cut as well when it was told to wait", async () => {
    const { answered, flood } = await sender(port, 8 * MB, "/paused");
    await expect(answered()).resolves.toMatch(/^HTTP\/1\.1 403 /u);
    await flood();
    expect(asked?.bytesRead).toBeLessThan(ANYONE + SLACK);
  });

  // As the door of the agents' computers does (src/server/runner-door.ts).
  it("is read no further once whoever read it left half way", async () => {
    vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });
    const { answered, socket } = await sender(port, 8 * MB, "/left");
    socket.write(Buffer.alloc(8 * MB));
    await expect(answered()).resolves.toMatch(/^HTTP\/1\.1 400 /u);
    const mine = asked;
    // One more round with the server, that would have shown it.
    const other = await sender(port, 0, "/refused");
    await expect(other.answered()).resolves.toMatch(/^HTTP\/1\.1 403 /u);
    expect(mine?.bytesRead).toBeLessThan(ANYONE + SLACK);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts all that it is sent in, and not only what it says", async () => {
    const { answered, flood } = await sender(port, "chunked", "/refused");
    await expect(answered()).resolves.toMatch(/^HTTP\/1\.1 403 /u);
    await flood(Buffer.from(`1;${"x".repeat(8 * KB)}\r\n.\r\n`.repeat(8)));
    expect(asked?.bytesRead).toBeLessThan(ANYONE + SLACK);
  });

  it("is cut as well when it expects what the server doesn't know", async () => {
    const odd = { expect: "something" };
    const { answered, flood } = await sender(port, 8 * MB, "/refused", odd);
    await expect(answered()).resolves.toMatch(/^HTTP\/1\.1 417 /u);
    await flood();
    expect(asked?.bytesRead).toBeLessThan(ANYONE + SLACK);
  });

  it("is read as far as our page sends from whoever showed a key", async () => {
    const { answered, flood, heard, socket } = await sender(
      port,
      8 * MB,
      "/known"
    );
    await expect(answered()).resolves.toMatch(/^HTTP\/1\.1 410 /u);
    socket.write(Buffer.alloc(8 * MB));
    socket.write(NEXT);
    await until(() => times(heard(), 403) === 1);

    // The one after it on the connection has shown none.
    socket.write(
      `POST /refused HTTP/1.1\r\nhost: x\r\ncontent-length: ${8 * MB}\r\n\r\n`
    );
    await until(() => times(heard(), 403) === 2);
    const before = asked?.bytesRead ?? 0;
    await flood();
    expect(asked?.bytesRead).toBeLessThan(before + ANYONE + SLACK);
  });

  it("is cut past that, whoever sends it", async () => {
    const { answered, flood } = await sender(port, 2 * KNOWN, "/known");
    await answered();
    await flood();
    expect(asked?.bytesRead).toBeGreaterThan(KNOWN);
    expect(asked?.bytesRead).toBeLessThan(KNOWN + SLACK);
  });

  it.each([
    { ms: 10_000, path: "/refused" },
    { ms: 120_000, path: "/known" },
  ])("$path is cut after $ms ms, and not before", async ({ ms, path }) => {
    vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });
    const { answered, ended, socket } = await sender(port, MB, path);
    await answered();
    await until(() => vi.getTimerCount() === 1);
    vi.advanceTimersByTime(ms - 1);
    // One more round with the server, that would have shown it.
    const other = await sender(port, 0, "/refused");
    await other.answered();
    expect(socket.closed).toBeFalsy();
    vi.advanceTimersByTime(1);
    await expect(ended()).resolves.toBe("");
  });

  it("leaves nothing behind, however many come on one connection", async () => {
    vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });
    const { answered, heard, socket } = await sender(port, 0, "/refused");
    await answered();
    const before = asked?.listenerCount("close");
    for (let i = 1; i <= 20; i += 1) {
      socket.write(
        `POST /refused HTTP/1.1\r\nhost: x\r\ncontent-length: ${100 * KB}\r\n\r\n`
      );
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await until(() => times(heard(), 403) === i + 1);
      socket.write(Buffer.alloc(100 * KB));
    }
    socket.write(NEXT);
    await until(() => times(heard(), 403) === 22);
    expect(vi.getTimerCount()).toBe(0);
    expect(asked?.listenerCount("close")).toBe(before);
  });

  it("is forgotten when its sender gives up", async () => {
    vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });
    const { answered, socket } = await sender(port, MB, "/refused");
    await answered();
    await until(() => vi.getTimerCount() === 1);
    socket.destroy();
    await vi.waitFor(() => {
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe("a request the server is not done with", () => {
  it("isn't cut while its answer goes out", async () => {
    vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });
    const { heard, socket } = await sender(port, 100 * KB, "/slow");
    await until(() => heard().includes("begun"));
    vi.advanceTimersByTime(600_000);
    finish?.();
    await until(() => heard().includes("done"));
    expect(socket.closed).toBeFalsy();
    socket.write(Buffer.alloc(100 * KB));
    socket.write(NEXT);
    await until(() => times(heard(), 403) === 1);
  });

  it("isn't cut for its size when it is read to its end", async () => {
    const { heard, socket } = await sender(port, 4 * MB, "/taken");
    socket.write(Buffer.alloc(4 * MB));
    await until(() => heard().includes("took "));
    expect(heard()).toContain(`took ${4 * MB}`);
    socket.write(NEXT);
    await until(() => times(heard(), 403) === 1);
  });
});
