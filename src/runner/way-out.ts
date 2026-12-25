// The way out of a box whose environment was given a network (docs/adr/0016).
// The box has none: what its code sends to a proxy comes here, over calls this
// side left waiting in the box, and here is where it leads somewhere or not.
//
// Every connection asks the server first, which knows who may and where. Then
// its name is looked up once, every address it gives has to be of the internet,
// and the connection goes to one of those, since a second lookup could answer
// differently (DNS rebinding). A redirect is the code's to follow, through here
// again. Only TCP goes out. What is said over https is never read.
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  ServerResponse,
} from "node:http";
import { connect, isIP } from "node:net";
import type {
  BlockList,
  LookupFunction,
  Socket,
  TcpNetConnectOpts,
} from "node:net";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";

import { family, publicAddress } from "../shared/public-address.ts";
import { Names } from "./names.ts";
import type { Address } from "./names.ts";
import { bareName, placeUrl, REFUSED_TOLD } from "./wire.ts";
import type { Refused, RefusedFor } from "./wire.ts";

export interface WayOutOptions {
  // Whether the server lets the code go there. Rejects when it doesn't say.
  ask: (host: string, port: number) => Promise<RefusedFor | "yes">;
  // A call of the code's, once there is one.
  call: (signal: AbortSignal) => Promise<Socket>;
  // What the code is kept from besides what isn't of the internet: the server's
  // addresses, and those that whoever runs the link named.
  kept: () => Promise<BlockList>;
  // For tests: who connects and for how long it tries, the lookup, which
  // addresses count as public, and the most bytes.
  connectMs?: number;
  dial?: (o: TcpNetConnectOpts) => Socket;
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
// Each question takes one of those places for at least this long.
const PACE_MS = 100;
const AGAIN_MS = 500;
const CONNECT_MS = 10_000;
// Both ways together, for as long as the environment lasts.
const MOST_BYTES = 1024 * 1024 * 1024;
const COUNT_MS = 100;
const HEAD_BYTES = 32_768;

// Between the code and here, never for the site.
const HOP =
  /^(?:connection|keep-alive|proxy-.*|te|trailer|upgrade|host|http2-settings)$/iu;

const passed = (headers: IncomingHttpHeaders): IncomingHttpHeaders =>
  Object.fromEntries(
    Object.entries(headers).filter(([name]) => !HOP.test(name))
  );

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

// refused: told to whoever wrote the script. failed: as any site may.
type Way = { to: Address[]; url: URL } | "failed" | "refused";

const STATUS = { failed: 502, refused: 403 } as const;

export class WayOut {
  private readonly names = new Names();
  private readonly o: WayOutOptions;
  private readonly over = new AbortController();
  private readonly server = createServer({ maxHeaderSize: HEAD_BYTES });
  // Of the code's, and of the sites'.
  private readonly calls = new Set<Socket>();
  // The calls with a request that wasn't answered yet.
  private readonly answering = new WeakSet<Duplex>();
  private readonly sites = new Set<Socket>();
  private waiting = 0;
  private asking = 0;
  private readonly turns: (() => void)[] = [];
  private gone = 0;
  private readonly refused = new Map<string, RefusedFor>();
  private readonly counting: NodeJS.Timeout;

  constructor(o: WayOutOptions) {
    this.o = o;
    // Nothing may be thrown from here: it would end the link, and with it the
    // environments of everyone else.
    this.server.on("connect", (req, call, head) => {
      if (this.takes(call)) {
        this.tunnel(req, call, head).catch(() => {
          call.destroy();
        });
      }
    });
    this.server.on("request", (req, res) => {
      if (this.takes(req.socket)) {
        res.once("close", () => {
          this.answering.delete(req.socket);
        });
        this.forward(req, res).catch(() => {
          res.destroy();
        });
      }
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
    this.names.end();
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

  // A call has one request at a time. Node hands over every one it finds in
  // what came, so a call that doesn't wait for its answers would be a way around
  // how many calls there may be.
  private takes(call: Duplex): boolean {
    if (this.answering.has(call)) {
      call.destroy();
      return false;
    }
    this.answering.add(call);
    return true;
  }

  // ---------- where it leads ----------

  private keptFrom(url: URL, why: RefusedFor): "refused" {
    if (this.refused.size < REFUSED_TOLD) {
      this.refused.set(url.host, why);
    }
    return "refused";
  }

  private async ask(
    host: string,
    port: number,
    call: Duplex
  ): Promise<RefusedFor | "yes"> {
    if (this.turns.length >= MOST_CALLS) {
      throw new Error("Too many wait to ask");
    }
    if (this.asking >= MOST_ASKED) {
      // oxlint-disable-next-line promise/avoid-new -- given by the one before
      await new Promise<void>((resolve) => {
        this.turns.push(resolve);
      });
    } else {
      this.asking += 1;
    }
    const from = Date.now();
    try {
      // Whoever called may have gone while it waited.
      if (this.over.signal.aborted || call.destroyed) {
        throw new Error("Nobody waits for it");
      }
      return await this.o.ask(host, port);
    } finally {
      const next = setTimeout(
        () => {
          this.pass();
        },
        Math.max(0, PACE_MS - (Date.now() - from))
      );
      next.unref();
    }
  }

  private pass(): void {
    const turn = this.turns.shift();
    if (turn === undefined) {
      this.asking -= 1;
    } else {
      turn();
    }
  }

  private async way(host: string, port: number, call: Duplex): Promise<Way> {
    const url = placeUrl(host, port);
    if (url === undefined) {
      return "failed";
    }
    if (this.isSpent()) {
      return this.keptFrom(url, "much");
    }
    try {
      const said = await this.ask(host, port, call);
      if (said !== "yes") {
        return this.keptFrom(url, said);
      }
      const lookup = this.o.lookup ?? this.names.find;
      const isPublic = this.o.isPublic ?? publicAddress;
      const name = bareName(url);
      const [to, kept] = await Promise.all([
        isIP(name) === 0
          ? lookup(name)
          : [{ address: name, family: isIP(name) }],
        this.o.kept(),
      ]);
      const inside = to.some(
        ({ address }) =>
          !isPublic(address) || kept.check(address, family(address))
      );
      if (inside) {
        return this.keptFrom(url, "inside");
      }
      return to.length === 0 || this.over.signal.aborted || call.destroyed
        ? "failed"
        : { to, url };
    } catch {
      return "failed";
    }
  }

  // To an address that was checked, and only for so long until it is there.
  private dial(to: Address[], host: string, port: number): Socket {
    const site = (this.o.dial ?? connect)({
      allowHalfOpen: true,
      host,
      lookup: only(to),
      port,
    });
    this.sites.add(site);
    const late = setTimeout(() => {
      site.destroy();
    }, this.o.connectMs ?? CONNECT_MS);
    site.once("connect", () => {
      clearTimeout(late);
    });
    site.once("close", () => {
      clearTimeout(late);
      this.sites.delete(site);
      this.gone += site.bytesRead + site.bytesWritten;
    });
    return site;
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
    const way = await this.way(host, Number(port), call);
    if (typeof way === "string") {
      call.end(`HTTP/1.1 ${STATUS[way]} PopOS\r\nconnection: close\r\n\r\n`);
      return;
    }
    const site = this.dial(way.to, bareName(way.url), Number(port));
    site.on("error", () => {
      site.destroy();
    });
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
    const way = await this.way(asked.hostname, port, req.socket);
    if (typeof way === "string") {
      res.writeHead(STATUS[way], { connection: "close" }).end();
      return;
    }
    try {
      const answer = await this.answerOf(req, res, () =>
        this.dial(way.to, bareName(asked), port)
      );
      const { headers, statusCode = 0 } = answer;
      if (statusCode < 200 || statusCode > 599) {
        throw new Error("Not an answer there is");
      }
      res.writeHead(statusCode, passed(headers));
      await pipeline(answer, res);
    } catch {
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(STATUS.failed, { connection: "close" }).end();
      }
    }
  }

  // What the site answers. It may do so before it has the whole request, hang
  // up at any time, or say what nobody asked for.
  private async answerOf(
    req: IncomingMessage,
    res: ServerResponse,
    dial: () => Socket
  ): Promise<IncomingMessage> {
    const asked = new URL(req.url ?? "");
    const up = httpRequest({
      createConnection: dial,
      headers: { ...passed(req.headers), host: asked.host },
      host: bareName(asked),
      method: req.method,
      path: `${asked.pathname}${asked.search}`,
      port: asked.port,
      signal: this.over.signal,
    });
    res.once("close", () => {
      up.destroy();
    });
    // oxlint-disable-next-line promise/avoid-new -- one of several events
    return await new Promise((resolve, reject) => {
      up.on("error", reject);
      up.on("response", resolve);
      up.on("upgrade", (_answer, site) => {
        site.destroy();
        reject(new Error("Nobody asked for another protocol"));
      });
      pipeline(req, up).catch(reject);
    });
  }
}
