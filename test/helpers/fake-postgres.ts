// A PostgreSQL that takes every connection and answers nothing but the start of one: enough for a test to end its
// connections the ways a real one does, on any system and without Docker.
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";

import type { PoolConfig } from "pg";

const message = (type: string, body: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};

// Signed in without a password, and ready for a query.
const READY = Buffer.concat([
  message("R", Buffer.alloc(4)),
  message("Z", Buffer.from("I")),
]);

// An error ("E") or a notice ("N"), which are told the same way.
const said = (type: "E" | "N", code: string, words: string): Buffer =>
  message(type, Buffer.from(`SFATAL\0C${code}\0M${words}\0\0`));

export interface FakePostgres {
  connection: PoolConfig;
  // The connections still open, the oldest first.
  open: Socket[];
  // How many queries came, on any connection.
  queries: () => number;
  // Ends every connection as a server that stops does, with this code and these words.
  end: (code: string, words: string) => void;
  // The same as one that crashed or was stopped at once does: the code comes in a notice.
  crash: (code: string, words: string) => void;
  // The same with an error of the query that is running, which leaves the connection up.
  fail: (code: string, words: string) => void;
  close: () => Promise<void>;
}

export async function fakePostgres(): Promise<FakePostgres> {
  const open: Socket[] = [];
  let queries = 0;
  const server = createServer((socket) => {
    open.push(socket);
    socket.on("error", () => {
      socket.destroy();
    });
    socket.on("close", () => {
      open.splice(open.indexOf(socket), 1);
    });
    socket.once("data", () => {
      socket.write(READY);
      socket.on("data", (sent) => {
        queries += sent.toString("latin1").startsWith("Q") ? 1 : 0;
      });
    });
  });
  // oxlint-disable-next-line promise/avoid-new -- node's server only says it with an event
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a server on a port has an address of this kind
  const { port } = server.address() as AddressInfo;
  return {
    connection: {
      database: "chat",
      host: "127.0.0.1",
      password: "s3cret",
      port,
      user: "chat_app",
    },
    open,
    queries: () => queries,
    end: (code, words) => {
      for (const socket of open) {
        socket.end(said("E", code, words));
      }
    },
    crash: (code, words) => {
      for (const socket of open) {
        socket.end(said("N", code, words));
      }
    },
    fail: (code, words) => {
      for (const socket of open) {
        socket.write(
          Buffer.concat([
            said("E", code, words),
            message("Z", Buffer.from("I")),
          ])
        );
      }
    },
    close: async () => {
      for (const socket of open) {
        socket.destroy();
      }
      // oxlint-disable-next-line promise/avoid-new -- node's server only says it with a callback
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
