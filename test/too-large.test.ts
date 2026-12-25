// What someone hears when what they send is past the limit: that it is too big,
// and not a dropped connection, however slowly they send it. What is left of it
// is read only up to a size and a time.
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, it } from "vitest";

import { body } from "../src/server/guard";
import { refuseTooLarge } from "../src/server/too-large";
import { sender, until } from "./helpers/slow-sender";

const KB = 1024;
const MB = 1024 * KB;
const LIMIT = 64 * KB;

let server: Server | undefined;
let asked: IncomingMessage | undefined;
let refused = false;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  asked = undefined;
  refused = false;
});

async function refusing(
  o?: { bytes: number; ms: number },
  first?: number
): Promise<number> {
  const mine = createServer((req, res) => {
    asked = req;
    const read = async (): Promise<void> => {
      try {
        // As long as it takes to know who asks.
        await delay(first);
        await body(req, LIMIT);
        res.writeHead(204).end();
      } catch {
        refuseTooLarge(req, res, { "x-content-type-options": "nosniff" }, o);
        refused = true;
      }
    };
    void read();
  });
  server = mine;
  mine.listen(0, "127.0.0.1");
  await once(mine, "listening");
  const at = mine.address();
  return at !== null && typeof at === "object" ? at.port : 0;
}

describe("a request too big to be taken", () => {
  it("is told so while it is still being sent, and its connection ends in peace", async () => {
    const port = await refusing();
    const { ended, heard, socket } = await sender(port, MB);
    // It reads only once it has sent it all, as whoever is far away.
    socket.pause();
    socket.write(Buffer.alloc(LIMIT + 1));
    await until(() => refused);
    for (let sent = LIMIT + 1; sent < MB; sent += LIMIT) {
      socket.write(Buffer.alloc(Math.min(LIMIT, MB - sent)));
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await delay(5);
    }
    socket.resume();
    await expect(ended()).resolves.toBe("");
    expect(heard()).toMatch(/^HTTP\/1\.1 413 /u);
    expect(heard()).toMatch(/^connection: close\r$/imu);
    expect(heard()).toMatch(/^x-content-type-options: nosniff\r$/imu);
  });

  it.each([0, 50])(
    "is told so when all of it had arrived, %i ms before",
    async (first) => {
      const port = await refusing(undefined, first);
      const { ended, heard, socket } = await sender(port, LIMIT + 1);
      socket.write(Buffer.alloc(LIMIT + 1));
      await expect(ended()).resolves.toBe("");
      expect(heard()).toMatch(/^HTTP\/1\.1 413 /u);
    }
  );

  it("is told so every time to whoever sends it at once, as a page does", async () => {
    const port = await refusing();
    const sent = "x".repeat(9 * MB);
    const answers: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        const { status } = await fetch(`http://127.0.0.1:${port}/rpc`, {
          body: sent,
          method: "POST",
        });
        answers.push(String(status));
      } catch {
        answers.push("dropped");
      }
    }
    expect(answers).toStrictEqual(Array.from({ length: 20 }, () => "413"));
  });

  it("is cut once it goes on past what may be thrown away", async () => {
    const port = await refusing({ bytes: 256 * KB, ms: 60_000 });
    const { flood } = await sender(port, 1024 * MB);
    const sent = await flood();
    expect(asked?.destroyed).toBeTruthy();
    // More than that is what the system itself holds of a connection.
    expect(sent).toBeLessThan(32 * MB);
  });

  it("is cut when it stops half way", async () => {
    const port = await refusing({ bytes: MB, ms: 100 });
    const { ended, heard, socket } = await sender(port, MB);
    const from = Date.now();
    socket.write(Buffer.alloc(LIMIT + 1));
    await ended();
    expect(Date.now() - from).toBeLessThan(4000);
    expect(heard()).toMatch(/^HTTP\/1\.1 413 /u);
    expect(asked?.destroyed).toBeTruthy();
  });

  it("keeps nobody else waiting when its sender gives up", async () => {
    const port = await refusing();
    const { heard, socket } = await sender(port, MB);
    socket.write(Buffer.alloc(LIMIT + 1));
    await until(() => heard() !== "");
    socket.destroy();
    await until(() => asked?.destroyed === true);
    const { status } = await fetch(`http://127.0.0.1:${port}/rpc`, {
      body: "x",
      method: "POST",
    });
    expect(status).toBe(204);
  });
});
