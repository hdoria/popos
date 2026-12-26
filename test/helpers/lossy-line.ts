// The way between a phone and its server, that breaks when a test says: the server takes what was asked, and its answer
// never comes back.
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { freePort } from "./postgres-proof";

export interface LossyLine {
  close: () => Promise<void>;
  /** The next `method` reaches the server, and the line falls before its answer. Down: it stays so until `up`. */
  lose: (method: string, stays: boolean) => void;
  /** How many answers were lost. */
  lost: () => number;
  readonly origin: string;
  up: () => void;
}

/** Whether this is the phone asking for `method` (its Request, in core/Link.ts). */
const asksFor = (body: Buffer, method: string): boolean =>
  body.toString().includes(`"method":${JSON.stringify(method)}`);

export const lossyLine = async (server: string): Promise<LossyLine> => {
  const streams = new Set<ServerResponse>();
  let losing: { method: string; stays: boolean } | null = null;
  let down = false;
  let lost = 0;
  const pass = (
    asked: IncomingMessage,
    answer: ServerResponse,
    body: Buffer
  ): void => {
    if (down) {
      answer.destroy();
      return;
    }
    const cut = (): void => {
      answer.destroy();
    };
    if (losing !== null && asksFor(body, losing.method)) {
      down = losing.stays;
      losing = null;
      lost += 1;
      // The server says it took the request, and its answer goes down a line that nobody reads any more.
      for (const stream of streams) {
        stream.destroy();
      }
      streams.clear();
    }
    const passed = request(
      new URL(asked.url ?? "/", server),
      { headers: asked.headers, method: asked.method, timeout: 120_000 },
      (said) => {
        answer.writeHead(said.statusCode ?? 502, said.headers);
        if (asked.url?.startsWith("/events") === true) {
          streams.add(answer);
          answer.on("close", () => {
            streams.delete(answer);
          });
        }
        said.on("error", cut);
        said.pipe(answer);
      }
    );
    passed.on("error", cut);
    passed.end(body);
  };
  const line = createServer((asked, answer) => {
    const parts: Uint8Array[] = [];
    asked.on("data", (part: Uint8Array) => {
      parts.push(part);
    });
    asked.on("end", () => {
      pass(asked, answer, Buffer.concat(parts));
    });
  });
  const port = await freePort();
  line.listen(port, "127.0.0.1");
  await once(line, "listening");
  return {
    close: async () => {
      line.closeAllConnections();
      line.close();
      await once(line, "close");
    },
    lose: (method, stays) => {
      losing = { method, stays };
    },
    lost: () => lost,
    origin: `http://127.0.0.1:${String(port)}`,
    up: () => {
      down = false;
    },
  };
};
