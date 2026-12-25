// How much the server still reads of a request it already answered (index.ts).
//
// An answer may go out before all that was sent with it came: a wrong key,
// another site's page, a path that isn't here. Node then reads the rest and
// throws it away, so that the answer is heard and the connection serves the
// next request, but it does so for as long as more comes. Past the size or the
// time here, the connection is cut.
//
// What is too big to be taken has the same limits in too-large.ts: its answer
// only ends after that, and nothing is left for this.
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import { FORM_REST, REST } from "./too-large";
import type { Rest } from "./too-large";

function cutPast(req: IncomingMessage, rest: Rest): void {
  const { socket } = req;
  // What came on the connection, and not only the body in it: chunks may bring
  // much more than what they say.
  const most = socket.bytesRead + rest.bytes;
  const late = setTimeout(() => {
    req.destroy();
  }, rest.ms);
  const count = (): void => {
    if (socket.bytesRead > most) {
      req.destroy();
    }
  };
  const over = (): void => {
    clearTimeout(late);
    req.off("data", count);
    req.off("close", over);
    socket.off("close", over);
  };
  req.on("data", count);
  // Node would throw away unseen what was told to wait.
  req.resume();
  req.once("close", over);
  // Node lets go of a request once it is answered: when its sender gives up,
  // only the connection says so.
  socket.once("close", over);
}

export class EarlyAnswers {
  readonly #known = new WeakSet<IncomingMessage>();

  constructor(server: Server) {
    server.on("request", (req, res) => {
      this.#follow(req, res);
    });
    // Node would give this same answer by itself, and tell nobody.
    server.on("checkExpectation", (req, res) => {
      this.#follow(req, res);
      res.writeHead(417).end();
    });
  }

  // Whoever sends it has shown a key that opens something here. A page, or an
  // agents' computer, may be sending a file when it is told that its line is
  // gone, and has to hear it to go on: it has the room of our longest call.
  known(req: IncomingMessage): void {
    this.#known.add(req);
  }

  #follow(req: IncomingMessage, res: ServerResponse): void {
    // Before Node's own listener: a rest that nobody listens to by then is
    // thrown away unseen, and could not be counted.
    res.prependOnceListener("finish", () => {
      // All of it had arrived, or no more of it is read: its sender is gone, or
      // whoever read it left half way (`break` in a `for await`), and then the
      // request has no connection any more.
      if (!req.complete && !req.destroyed) {
        cutPast(req, this.#known.has(req) ? REST : FORM_REST);
      }
    });
  }
}
