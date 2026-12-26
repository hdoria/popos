// The way out of a box whose environment was given a network (docs/adr/0016).
// The box has none: what its code sends to a proxy comes here, over calls this
// side left waiting in the box, and here is where it leads somewhere or not.
//
// Every connection asks the server first, which knows who may and where. Then
// its name is looked up once, every address it gives has to be of the internet,
// and the connection goes to one of those, since a second lookup could answer
// differently (DNS rebinding). A redirect is the code's to follow, through here
// again. Only TCP goes out. What is said over https is never read, and of plain
// http only the heads are.
import { once } from "node:events";
import { connect, isIP } from "node:net";
import type { LookupFunction, Socket, TcpNetConnectOpts } from "node:net";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate as tick } from "node:timers/promises";

import { family, publicAddress } from "../shared/public-address.ts";
import { answerOf, headOf, requestOf } from "./head.ts";
import type { Asked } from "./head.ts";
import { plainName } from "./kept.ts";
import type { KeptFrom } from "./kept.ts";
import { Names } from "./names.ts";
import type { Address } from "./names.ts";
import { LITTLE_WAITS } from "./protocol.ts";
import { bareName, placeUrl, REFUSED_TOLD } from "./wire.ts";
import type { Refused, RefusedFor } from "./wire.ts";

export interface WayOutOptions {
  // Whether the server lets the code go there. Rejects when it doesn't say.
  ask: (host: string, port: number) => Promise<RefusedFor | "yes">;
  // A call of the code's, once there is one.
  call: (signal: AbortSignal) => Promise<Socket>;
  // What the code is kept from besides what isn't of the internet: the server's
  // names and addresses, and those that whoever runs the link named.
  kept: () => Promise<KeptFrom>;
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
// Each question takes one of those places for at least this long, and each call
// one of its own, whatever it is for.
const PACE_MS = 100;
const AGAIN_MS = 500;
const CONNECT_MS = 10_000;
// Both ways together, for as long as the environment lasts.
const MOST_BYTES = 1024 * 1024 * 1024;
const COUNT_MS = 100;
// How often a site may say that it is still there before it answers.
const MOST_WAITS = 8;
// For whoever called to read the last of it.
const LINGER_MS = 500;
// Of a call: two pipelines take a few more than Node warns about.
const LISTENERS = 20;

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

const STATUS = {
  failed: "502 Bad Gateway",
  refused: "403 Forbidden",
  unread: "400 Bad Request",
} as const;

const say = (call: Socket, why: keyof typeof STATUS): void => {
  call.end(
    `HTTP/1.1 ${STATUS[why]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
  );
};

// A request's own bytes. Another request after them isn't for the same site.
const first = (bytes: number): Transform => {
  let left = bytes;
  return new Transform({
    ...LITTLE_WAITS,
    transform(part: Buffer, _encoding, done) {
      const of = part.subarray(0, left);
      left -= of.length;
      done(null, of);
    },
  });
};

// Plain http. The site may answer before it has the whole request, hang up at
// any time, or say what nobody asked for.
const plainly = async (
  { body, head, waits }: NonNullable<Asked["plain"]>,
  call: Socket,
  site: Socket
): Promise<void> => {
  site.write(head, "latin1");
  if (waits) {
    call.write("HTTP/1.1 100 Continue\r\n\r\n");
  }
  call.pipe(first(body)).pipe(site);
  let answer: string | undefined = "more";
  try {
    for (let n = 0; answer === "more" && n <= MOST_WAITS; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      answer = answerOf(await headOf(site));
    }
  } catch {
    answer = undefined;
  }
  if (answer === undefined || answer === "more") {
    say(call, "failed");
    return;
  }
  call.write(answer, "latin1");
  await pipeline(site, call);
};

export class WayOut {
  private readonly names = new Names();
  private readonly o: WayOutOptions;
  private readonly over = new AbortController();
  // Of the code's, and of the sites'.
  private readonly calls = new Set<Socket>();
  private readonly sites = new Set<Socket>();
  private waiting = 0;
  // Places of calls that were over sooner than one may be.
  private resting = 0;
  private asking = 0;
  private readonly turns: (() => void)[] = [];
  private gone = 0;
  private readonly refused = new Map<string, RefusedFor>();
  private readonly counting: NodeJS.Timeout;

  constructor(o: WayOutOptions) {
    this.o = o;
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
    for (const { bytesRead, bytesWritten } of this.calls) {
      bytes += bytesRead + bytesWritten;
    }
    return bytes > (this.o.most ?? MOST_BYTES);
  }

  // ---------- the calls ----------

  private fill(): void {
    while (
      !this.over.signal.aborted &&
      this.waiting < SPARE &&
      this.waiting + this.resting + this.calls.size < MOST_CALLS
    ) {
      this.waiting += 1;
      void this.wait();
    }
  }

  private async wait(): Promise<void> {
    try {
      const call = await this.o.call(this.over.signal);
      const from = Date.now();
      this.calls.add(call);
      call.setMaxListeners(LISTENERS);
      call.once("close", () => {
        this.calls.delete(call);
        this.gone += call.bytesRead + call.bytesWritten;
        this.resting += 1;
        const rested = setTimeout(
          () => {
            this.resting -= 1;
            this.fill();
          },
          Math.max(0, PACE_MS - (Date.now() - from))
        );
        rested.unref();
      });
      call.on("error", () => {
        call.destroy();
      });
      if (this.over.signal.aborted) {
        call.destroy();
      } else {
        void this.serve(call);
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

  // One request, and then the call is over. Nothing may be thrown from here: it
  // would end the link, and with it the environments of everyone else.
  private async serve(call: Socket): Promise<void> {
    try {
      const asked = requestOf(await headOf(call));
      if (asked === undefined) {
        say(call, "unread");
      } else {
        await this.lead(asked, call);
      }
    } catch {
      call.destroy();
    }
    call.unpipe();
    call.resume();
    const late = setTimeout(() => {
      call.destroy();
    }, LINGER_MS);
    late.unref();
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
    call: Socket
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
      // Whoever called may have gone while it waited. Nobody is reading from the
      // call, so it only tells its end when it is asked.
      call.read(0);
      await tick();
      if (this.over.signal.aborted || call.destroyed || call.readableEnded) {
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

  private async way(host: string, port: number, call: Socket): Promise<Way> {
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
      const kept = await this.o.kept();
      if (kept.names.has(plainName(name))) {
        return this.keptFrom(url, "inside");
      }
      const to =
        isIP(name) === 0
          ? await lookup(name)
          : [{ address: name, family: isIP(name) }];
      const inside = to.some(
        ({ address }) =>
          !isPublic(address) || kept.addresses.check(address, family(address))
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
      ...LITTLE_WAITS,
      allowHalfOpen: true,
      host,
      lookup: only(to),
      port,
    });
    this.sites.add(site);
    site.on("error", () => {
      site.destroy();
    });
    const late = setTimeout(() => {
      site.destroy();
    }, this.o.connectMs ?? CONNECT_MS);
    site.once("connect", () => {
      clearTimeout(late);
    });
    site.once("close", () => {
      clearTimeout(late);
      this.sites.delete(site);
    });
    return site;
  }

  private async lead(asked: Asked, call: Socket): Promise<void> {
    const way = await this.way(asked.host, asked.port, call);
    if (typeof way === "string") {
      say(call, way);
      return;
    }
    const site = this.dial(way.to, bareName(way.url), asked.port);
    // Whoever called may give up before there is an answer.
    call.once("close", () => {
      site.destroy();
    });
    try {
      await Promise.race([
        once(site, "connect"),
        once(site, "close").then(() => {
          throw new Error("It did not connect");
        }),
      ]);
    } catch {
      say(call, "failed");
      return;
    }
    if (asked.plain === undefined) {
      // https, and whatever else the code says over a line of its own.
      call.write("HTTP/1.1 200 OK\r\n\r\n");
      await Promise.all([pipeline(call, site), pipeline(site, call)]);
    } else {
      await plainly(asked.plain, call, site);
    }
  }
}
