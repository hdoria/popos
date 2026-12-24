// The one way out a program is given: to its provider's own names, as a proxy
// on this machine's own address. What a workspace sends Codex, or xAI's list of
// models tells Grok, can name another address, and the program asks things of
// it with the account's credential before it says anything (docs/adr/0012).
import { once } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

const PORT = 443;

export class Outlet {
  private readonly names: ReadonlySet<string>;
  private readonly open = new Set<Duplex>();
  private listening: Promise<Server> | undefined;

  // `*` stands for one label, as in a certificate.
  constructor(names: readonly string[]) {
    this.names = new Set(names);
  }

  // Its address, as a program takes one.
  async url(): Promise<string> {
    this.listening ??= this.listen();
    const server = await this.listening;
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("the way out has no address");
    }
    return `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    const server = await this.listening;
    server?.close();
    server?.closeAllConnections();
    for (const end of this.open) {
      end.destroy();
    }
  }

  private async listen(): Promise<Server> {
    // Only a tunnel leads out.
    const server = createServer((_req, res) => {
      res.writeHead(403).end();
    });
    server.on("connect", (req, from: Duplex, head: Buffer) => {
      this.lead(req.url ?? "", from, head);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return server;
  }

  private lead(asked: string, from: Duplex, head: Buffer): void {
    from.on("error", () => {
      from.destroy();
    });
    const name = asked.slice(0, asked.lastIndexOf(":"));
    const known =
      this.names.has(name) || this.names.has(name.replace(/^[a-z0-9-]+/u, "*"));
    if (asked !== `${name}:${PORT}` || !known) {
      from.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    const to = connect(PORT, name, () => {
      from.write("HTTP/1.1 200 OK\r\n\r\n");
      to.write(head);
      from.pipe(to);
      to.pipe(from);
    });
    to.on("error", () => {
      to.destroy();
    });
    for (const [end, other] of [
      [from, to],
      [to, from],
    ] as const) {
      this.open.add(end);
      end.on("close", () => {
        this.open.delete(end);
        other.destroy();
      });
    }
  }
}
