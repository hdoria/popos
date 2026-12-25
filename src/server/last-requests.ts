// What is still open when the server stops (index.ts). A request it has whole
// and is still working on may be about to write, so it gets its answer: cut, its
// sender would read an error for something that was done. The rest would only
// keep the server from closing.
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

const closeWith = (req: IncomingMessage, res: ServerResponse): void => {
  res.once("finish", () => {
    req.socket.end();
  });
};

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
        closeWith(req, res);
      }
    });
  }

  // From now on no connection outlives the answer it is waiting for.
  stop(): void {
    this.stopping = true;
    for (const [res, req] of this.open) {
      closeWith(req, res);
    }
  }

  // How many connections it closed.
  cut(): number {
    const working = new Set<Socket>();
    for (const [res, { complete, socket }] of this.open) {
      if (complete && !res.writableEnded) {
        working.add(socket);
      }
    }
    const rest = [...this.sockets].filter((socket) => !working.has(socket));
    for (const socket of rest) {
      socket.destroy();
    }
    return rest.length;
  }
}
