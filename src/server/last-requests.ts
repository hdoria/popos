// What is still open when the server stops (index.ts). A request it has whole
// and is still working on may be about to write, so it gets its answer: cut, its
// sender would read an error for something that was done. The rest would only
// keep the server from closing.
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { stillSending } from "./outbox";

export class LastRequests {
  private readonly open = new Map<ServerResponse, IncomingMessage>();
  private readonly sockets = new Set<Socket>();
  private stopping = false;

  constructor(server: Server) {
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => {
        this.sockets.delete(socket);
      });
    });
    server.on("request", (req, res) => {
      this.open.set(res, req);
      res.once("close", () => {
        this.open.delete(res);
      });
      if (this.stopping) {
        this.closeWith(req, res);
      }
    });
  }

  // From now on no connection outlives the answer it is waiting for.
  stop(): void {
    this.stopping = true;
    for (const [res, req] of this.open) {
      this.closeWith(req, res);
    }
  }

  // How many connections it closed. An answer nobody reads is no work either,
  // also while whoever writes it waits to end it (event-stream.ts, outbox.ts).
  cut(): number {
    const working = new Set<Socket>();
    for (const [res, { complete, socket }] of this.open) {
      const unread = res.writableNeedDrain || stillSending(res);
      if (complete && !res.writableEnded && !unread) {
        working.add(socket);
      }
    }
    const rest = [...this.sockets].filter((socket) => !working.has(socket));
    for (const socket of rest) {
      socket.destroy();
    }
    return rest.length;
  }

  // Unless another request came on the same connection and waits its turn.
  private closeWith({ socket }: IncomingMessage, res: ServerResponse): void {
    res.once("finish", () => {
      this.open.delete(res);
      if (![...this.open.values()].some((req) => req.socket === socket)) {
        socket.end();
      }
    });
  }
}
