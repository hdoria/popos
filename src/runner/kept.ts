// The addresses that what runs in a box is kept from (way-out.ts), besides the
// ones that aren't of the internet.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { BlockList } from "node:net";

import { blocks, family } from "../shared/public-address.ts";
import { Names } from "./names.ts";
import type { Address } from "./names.ts";

const KEPT_MS = 30_000;

// "203.0.113.7, 2001:db8::/32", as whoever runs the link writes them.
// Undefined: one of them isn't an address.
export function rangesOf(text: string): [string, number][] | undefined {
  const ranges: [string, number][] = [];
  for (const one of text.split(/[\s,]+/u).filter(Boolean)) {
    const [net = "", bits, more] = one.split("/");
    const most = isIP(net) === 6 ? 128 : 32;
    const size = bits === undefined ? most : Number(bits);
    const whole = bits === undefined || /^\d{1,3}$/u.test(bits);
    if (isIP(net) === 0 || !whole || size > most || more !== undefined) {
      return undefined;
    }
    ranges.push([net, size]);
  }
  return ranges;
}

const isUnknown = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ENOTFOUND";

const system = async (host: string): Promise<Address[]> =>
  await lookup(host, { all: true });

// A name may be written with the dot at its end, and leads to the same place.
export const plainName = (name: string): string =>
  name.toLowerCase().replace(/\.$/u, "");

export interface KeptFrom {
  addresses: BlockList;
  // As plainName writes them.
  names: ReadonlySet<string>;
}

// What a name leads to. system: undefined when nobody knows it.
interface Found {
  asSite: Address[];
  system: Address[] | undefined;
}

// The server's machine may have more behind its address than what it shows to
// the internet, and so may the link's own. Its names are looked up in both ways
// there are, by one lookup at a time for each: as the link itself does to call
// the server, and as it does for a site. The two may differ, since only the
// first reads the machine's own list of names (/etc/hosts).
export class Kept {
  private readonly found = new Map<
    string,
    { at: number; is: Promise<Found> }
  >();
  private readonly o: {
    // By whom the link calls the server. Without its address nothing goes out.
    own: string;
    ranges: [string, number][];
    // For tests: who looks up, in each way.
    asSite?: ((host: string) => Promise<Address[] | "unable">) | undefined;
    lookup?: ((host: string) => Promise<Address[]>) | undefined;
  };
  // What the name servers last said of each, for when they can't tell.
  private readonly last = new Map<string, Address[]>();
  private readonly sites = new Names();

  constructor(o: Kept["o"]) {
    this.o = o;
  }

  // server: what people call it, when it says so. A name nobody knows here
  // leads nowhere.
  async list(server?: string): Promise<KeptFrom> {
    const { own, ranges } = this.o;
    const names = [own, ...(server === undefined ? [] : [server])];
    const found = await Promise.all(
      names.map(async (name) => await this.of(name))
    );
    if (found[0]?.system === undefined) {
      throw new Error("Nobody knows the server's name");
    }
    const all = found
      .flatMap(({ asSite, system: known = [] }) => [...known, ...asSite])
      .map(({ address }): [string, number] => [
        address,
        family(address) === "ipv6" ? 128 : 32,
      ]);
    return {
      addresses: blocks([...ranges, ...all]),
      names: new Set(names.map(plainName)),
    };
  }

  private async look(name: string): Promise<Found> {
    const asSite = this.o.asSite ?? this.sites.all;
    const [known, found] = await Promise.allSettled([
      (this.o.lookup ?? system)(name),
      isIP(name) === 0 ? asSite(name) : [],
    ]);
    if (known.status === "rejected" && !isUnknown(known.reason)) {
      throw known.reason;
    }
    if (found.status === "rejected") {
      throw found.reason;
    }
    const own = known.status === "fulfilled" ? known.value : undefined;
    if (found.value !== "unable") {
      this.last.set(name, found.value);
    } else if (own === undefined) {
      throw new Error("Nobody can tell where the server's name leads");
    }
    return { asSite: this.last.get(name) ?? [], system: own };
  }

  private async of(name: string): Promise<Found> {
    const before = this.found.get(name);
    if (before !== undefined && Date.now() - before.at < KEPT_MS) {
      return await before.is;
    }
    const is = this.look(name);
    this.found.set(name, { at: Date.now(), is });
    try {
      return await is;
    } catch (error) {
      this.found.delete(name);
      throw error;
    }
  }
}
