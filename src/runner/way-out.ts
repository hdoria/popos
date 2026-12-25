// The way out of a box whose environment was given a network (docs/adr/0016).
// The box has none: what its code sends to a proxy comes here, over calls this
// side left waiting in the box, and here is where it leads somewhere or not.
//
// Every connection asks the server first, which knows who may and where. Then
// its name is looked up once, every address it gives has to be of the internet,
// and the connection goes to one of those, since a second lookup could answer
// differently (DNS rebinding). A redirect is the code's to follow, through here
// again. Only TCP goes out. What is said over https is never read.
import { lookup as lookUp } from "node:dns/promises";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  ServerResponse,
} from "node:http";
import { connect, isIP } from "node:net";
import type { LookupFunction, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";

import { publicAddress } from "../shared/public-address.ts";
import { placeUrl, REFUSED_TOLD } from "./wire.ts";
import type { Refused, RefusedFor } from "./wire.ts";

interface Address {
  address: string;
  family: number;
}

export interface WayOutOptions {
  // Whether the server lets the code go there. Rejects when it doesn't say.
  ask: (host: string, port: number) => Promise<RefusedFor | "yes">;
  // A call of the code's, once there is one.
  call: (signal: AbortSignal) => Promise<Socket>;
  // The server's own name, which the code is kept from.
  server: string;
  // For tests: the lookup, which addresses count as public, and the most bytes.
  isPublic?: (ip: string) => boolean;
  lookup?: (host: string) => Promise<Address[]>;
  most?: number;
}

// Calls left waiting in the box, and all there may be at once.
const SPARE = 4;
const MOST_CALLS = 32;
// Questions of an environment the server has at once. A script may try places as
// fast as it can, and with every box doing so the link still has to get through
// (WIRE.requests).
const MOST_ASKED = 2;
const AGAIN_MS = 500;
const CONNECT_MS = 10_000;
// Both ways together, for as long as the environment lasts.
const MOST_BYTES = 1024 * 1024 * 1024;
const COUNT_MS = 500;
const HEAD_BYTES = 32_768;

// Between the code and here, never for the site.
const HOP =
  /^(?:connection|keep-alive|proxy-.*|te|trailer|upgrade|host|http2-settings)$/iu;

const passed = (headers: IncomingHttpHeaders): IncomingHttpHeaders =>
  Object.fromEntries(
    Object.entries(headers).filter(([name]) => !HOP.test(name))
  );

const allOf = async (host: string): Promise<Address[]> =>
  await lookUp(host, { all: true });

// Answers with what was checked, whatever it is asked.
const only =
  (to: Address[]): LookupFunction =>
  (_host, o, done) => {
    const [first] = to;
    if (o.all === true) {
      done(null, to);
    } else {
      done(null, first?.address ?? "", first?.family);
    }
  };

const bare = (url: URL): string => url.hostname.replaceAll(/^\[|\]$/gu, "");

// refused: told to whoever wrote the script. failed: as any site may.
type Way = { to: Address[]; url: URL } | "failed" | "refused";

const STATUS = { failed: 502, refused: 403 } as const;

export class WayOut {
  private readonly o: WayOutOptions;
  private readonly over = new AbortController();
  private readonly server = createServer({ maxHeaderSize: HEAD_BYTES });
  // Of the code's, and of the sites'.
  private readonly calls = new Set<Socket>();
  private readonly sites = new Set<Socket>();
  private waiting = 0;
  private asking = 0;
  private readonly turns: (() => void)[] = [];
  private gone = 0;
  private readonly refused = new Map<string, RefusedFor>();
  private readonly counting: NodeJS.Timeout;

  constructor(o: WayOutOptions) {
    this.o = o;
    this.server.on("connect", (req, call, head) => {
      void this.tunnel(req, call, head);
    });
    this.server.on("request", (req, res) => {
      void this.forward(req, res);
    });
    // It never listens: the calls are handed to it.
    this.server.on("clientError", (_error, call) => {
      call.destroy();
    });
    this.counting = setInterval(() => {
      if (this.isSpent()) {
        this.cut();
      }
    }, COUNT_MS);
    this.fill();
  }

  // What the code was kept from since this was last asked.
  told(): Refused[] {
    const all = [...this.refused].map(([place, why]) => ({ place, why }));
    this.refused.clear();
    return all.slice(0, REFUSED_TOLD);
  }

  end(): void {
    this.over.abort();
    clearInterval(this.counting);
    this.cut();
  }

  private cut(): void {
    for (const one of [...this.calls, ...this.sites]) {
      one.destroy();
    }
  }

  private isSpent(): boolean {
    let bytes = this.gone;
    for (const { bytesRead, bytesWritten } of this.sites) {
      bytes += bytesRead + bytesWritten;
    }
    return bytes > (this.o.most ?? MOST_BYTES);
  }

  // ---------- the calls ----------

  private fill(): void {
    while (
      !this.over.signal.aborted &&
      this.waiting < SPARE &&
      this.waiting + this.calls.size < MOST_CALLS
    ) {
      this.waiting += 1;
      void this.wait();
    }
  }

  private async wait(): Promise<void> {
    try {
      const call = await this.o.call(this.over.signal);
      this.calls.add(call);
      call.once("close", () => {
        this.calls.delete(call);
        this.fill();
      });
      if (this.over.signal.aborted) {
        call.destroy();
      } else {
        this.server.emit("connection", call);
        call.resume();
      }
      this.waiting -= 1;
      this.fill();
    } catch {
      // The environment is ending, or the box is busy with something else.
      const again = setTimeout(() => {
        this.waiting -= 1;
        this.fill();
      }, AGAIN_MS);
      again.unref();
    }
  }

  // ---------- where it leads ----------

  private keptFrom(url: URL, why: RefusedFor): "refused" {
    if (this.refused.size < REFUSED_TOLD) {
      this.refused.set(url.host, why);
    }
    return "refused";
  }

  private async ask(host: string, port: number): Promise<RefusedFor | "yes"> {
    if (this.asking >= MOST_ASKED) {
      // oxlint-disable-next-line promise/avoid-new -- given by the one before
      await new Promise<void>((resolve) => {
        this.turns.push(resolve);
      });
    } else {
      this.asking += 1;
    }
    try {
      this.over.signal.throwIfAborted();
      return await this.o.ask(host, port);
    } finally {
      const turn = this.turns.shift();
      if (turn === undefined) {
        this.asking -= 1;
      } else {
        turn();
      }
    }
  }

  private async way(host: string, port: number): Promise<Way> {
    const url = placeUrl(host, port);
    if (url === undefined) {
      return "failed";
    }
    if (this.isSpent()) {
      return this.keptFrom(url, "much");
    }
    try {
      const said = await this.ask(host, port);
      if (said !== "yes") {
        return this.keptFrom(url, said);
      }
      const lookup = this.o.lookup ?? allOf;
      const isPublic = this.o.isPublic ?? publicAddress;
      const name = bare(url);
      const [to, own] = await Promise.all([
        isIP(name) === 0
          ? lookup(name)
          : [{ address: name, family: isIP(name) }],
        // The server's own machine may have more behind that address than what
        // it shows to the internet.
        lookup(this.o.server),
      ]);
      const inside = to.some(
        ({ address }) =>
          !isPublic(address) || own.some((mine) => mine.address === address)
      );
      if (inside) {
        return this.keptFrom(url, "inside");
      }
      return to.length === 0 || this.over.signal.aborted
        ? "failed"
        : { to, url };
    } catch {
      return "failed";
    }
  }

  private site(one: Socket): void {
    this.sites.add(one);
    one.once("close", () => {
      this.sites.delete(one);
      this.gone += one.bytesRead + one.bytesWritten;
    });
  }

  // https, and whatever else the code says over a line of its own.
  private async tunnel(
    req: IncomingMessage,
    call: Duplex,
    head: Buffer
  ): Promise<void> {
    call.on("error", () => {
      call.destroy();
    });
    const { host = "", port = "" } =
      /^(?<host>.+):(?<port>\d{1,5})$/u.exec(req.url ?? "")?.groups ?? {};
    const way = await this.way(host, Number(port));
    if (typeof way === "string") {
      call.end(`HTTP/1.1 ${STATUS[way]} PopOS\r\nconnection: close\r\n\r\n`);
      return;
    }
    const site = connect({
      allowHalfOpen: true,
      host: bare(way.url),
      lookup: only(way.to),
      port: Number(port),
    });
    this.site(site);
    site.on("error", () => {
      site.destroy();
    });
    const late = setTimeout(() => {
      site.destroy();
    }, CONNECT_MS);
    // Whoever called may give up before there is an answer.
    const left = (): void => {
      site.destroy();
    };
    call.once("close", left);
    try {
      await Promise.race([
        once(site, "connect"),
        once(site, "close").then(() => {
          throw new Error("It did not connect");
        }),
      ]);
    } catch {
      call.end(`HTTP/1.1 ${STATUS.failed} PopOS\r\nconnection: close\r\n\r\n`);
      return;
    } finally {
      clearTimeout(late);
    }
    call.write("HTTP/1.1 200 OK\r\n\r\n");
    site.write(head);
    try {
      await Promise.all([pipeline(call, site), pipeline(site, call)]);
    } catch {
      call.destroy();
      site.destroy();
    }
  }

  // Plain http. The site is told the name that was asked about, from the address,
  // and not the one the code wrote.
  private async forward(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const text = req.url ?? "";
    const asked = URL.canParse(text) ? new URL(text) : undefined;
    if (asked?.protocol !== "http:") {
      res.writeHead(400).end();
      return;
    }
    const port = asked.port === "" ? 80 : Number(asked.port);
    const way = await this.way(asked.hostname, port);
    if (typeof way === "string") {
      res.writeHead(STATUS[way], { connection: "close" }).end();
      return;
    }
    const up = httpRequest({
      agent: false,
      headers: passed(req.headers),
      host: bare(asked),
      lookup: only(way.to),
      method: req.method,
      path: `${asked.pathname}${asked.search}`,
      port,
      signal: this.over.signal,
    });
    up.once("socket", (site) => {
      this.site(site);
    });
    const late = setTimeout(() => {
      up.destroy();
    }, CONNECT_MS);
    up.once("socket", (site) => {
      site.once("connect", () => {
        clearTimeout(late);
      });
    });
    up.once("close", () => {
      clearTimeout(late);
    });
    res.once("close", () => {
      up.destroy();
    });
    up.on("response", (answer) => {
      res.writeHead(answer.statusCode ?? 502, passed(answer.headers));
      pipeline(answer, res).catch(() => {
        res.destroy();
      });
    });
    // It may hang up after all of the request went, too.
    up.on("error", () => {
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(STATUS.failed, { connection: "close" }).end();
      }
    });
    // Whoever called may give up halfway.
    await pipeline(req, up).catch(() => up.destroy());
  }
}
