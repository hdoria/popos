// What the server cuts when it stops, and what it lets end
// (src/server/last-requests.ts).
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { connect } from "node:net";
import type { Socket } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openEventStream } from "../src/server/event-stream";
import type { EventStream } from "../src/server/event-stream";
import { LastRequests } from "../src/server/last-requests";

const LONG = Buffer.alloc(20_000_000);

const get = (path: string): string => `GET ${path} HTTP/1.1\r\nhost: x\r\n\r\n`;

describe("the last requests of a server that stops", () => {
  let server: Server;
  let last: LastRequests;
  let done: EventTarget;
  let working: number;
  let stream: EventStream | undefined;
  const clients: Socket[] = [];

  const send = async (text: string): Promise<Socket> => {
    const address = server.address();
    const port = typeof address === "object" ? (address?.port ?? 0) : 0;
    const client = connect(port, "127.0.0.1");
    client.on("error", () => {});
    clients.push(client);
    await once(client, "connect");
    client.write(text);
    return client;
  };
  const connections = async (): Promise<number> =>
    // oxlint-disable-next-line promise/avoid-new -- it only takes a callback
    await new Promise((resolve) => {
      server.getConnections((_error, count) => {
        resolve(count);
      });
    });

  beforeEach(async () => {
    done = new EventTarget();
    working = 0;
    stream = undefined;
    server = createServer((req, res) => {
      void (async () => {
        for await (const _part of req) {
          // All of it first, as the server's own.
        }
        if (req.url === "/long") {
          res.end(LONG);
          return;
        }
        if (req.url === "/events") {
          const page = { acceptEncoding: "gzip", userAgent: "Mozilla/5.0" };
          stream = openEventStream(res, page, {});
          // More than the connection holds while nobody reads it.
          stream.write(randomBytes(20_000_000).toString("hex"));
          return;
        }
        working += 1;
        await once(done, req.url ?? "");
        res.end("saved");
      })().catch(() => null);
    });
    last = new LastRequests(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });

  afterEach(() => {
    for (const client of clients.splice(0)) {
      client.destroy();
    }
    server.close();
  });

  it("lets one it is working on end, and its server close", async () => {
    const client = await send(
      "POST /join HTTP/1.1\r\nhost: x\r\ncontent-length: 2\r\n\r\n{}"
    );
    let heard = "";
    client.setEncoding("utf-8").on("data", (part: string) => {
      heard += part;
    });
    await vi.waitFor(() => {
      expect(working).toBe(1);
    });
    const closed = once(server, "close");
    last.stop();
    server.close();
    expect(last.cut()).toBe(0);
    done.dispatchEvent(new Event("/join"));
    await closed;
    await vi.waitFor(() => {
      expect(heard).toContain("saved");
    });
  });

  it("answers every request of a connection before it closes it", async () => {
    const client = await send(get("/first") + get("/second"));
    let heard = "";
    client.setEncoding("utf-8").on("data", (part: string) => {
      heard += part;
    });
    // A loaded machine takes longer than the second this waits by default.
    await vi.waitFor(
      () => {
        expect(working).toBe(2);
      },
      { timeout: 15_000 }
    );
    const ended = once(client, "end");
    last.stop();
    server.close();
    done.dispatchEvent(new Event("/first"));
    await vi.waitFor(() => {
      expect(heard).toContain("saved");
    });
    done.dispatchEvent(new Event("/second"));
    await ended;
    expect(heard.split("saved")).toHaveLength(3);
  });

  it("says on the last answer of a connection that it closes", async () => {
    const client = await send(get("/first") + get("/second"));
    let heard = "";
    client.setEncoding("utf-8").on("data", (part: string) => {
      heard += part;
    });
    // A loaded machine takes longer than the second this waits by default.
    await vi.waitFor(
      () => {
        expect(working).toBe(2);
      },
      { timeout: 15_000 }
    );
    const ended = once(client, "end");
    last.stop();
    server.close();
    // Came with the server already stopping: the last one is this now.
    client.write(get("/third"));
    await vi.waitFor(() => {
      expect(working).toBe(3);
    });
    for (const path of ["/first", "/second", "/third"]) {
      done.dispatchEvent(new Event(path));
    }
    await ended;
    const answers = heard.split("saved").slice(0, -1);
    expect(
      answers.map((a) => /^connection: (?<said>.+)\r$/imu.exec(a)?.groups?.said)
    ).toStrictEqual(["keep-alive", "keep-alive", "close"]);
  });

  it("cuts a page that stopped reading its events", async () => {
    const client = await send(get("/events"));
    client.pause();
    await vi.waitFor(() => {
      expect(stream?.unsent()).toBeGreaterThan(0);
    });
    const closed = once(server, "close");
    last.stop();
    server.close();
    stream?.end();
    expect(last.cut()).toBe(1);
    await closed;
  });

  it.each([
    ["stopped in its headers", "POST /join HTTP/1.1\r\nhost:"],
    [
      "stopped in its body",
      "POST /join HTTP/1.1\r\nhost: x\r\ncontent-length: 9\r\n\r\n{",
    ],
    ["reads no more of its answer", "GET /long HTTP/1.1\r\nhost: x\r\n\r\n"],
  ])("cuts one that %s", async (_what, text) => {
    const client = await send(text);
    client.pause();
    await vi.waitFor(async () => {
      await expect(connections()).resolves.toBe(1);
    });
    // The time to read what came.
    await expect.poll(() => client.bytesWritten).toBe(text.length);
    const closed = once(server, "close");
    server.close();
    await vi.waitFor(() => {
      expect(last.cut()).toBe(1);
    });
    await closed;
  });
});
