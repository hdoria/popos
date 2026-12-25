// The addresses that what runs in a box is kept from (way-out.ts), besides the
// ones that aren't of the internet.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { BlockList } from "node:net";

import { blocks, family } from "../shared/public-address.ts";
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

// The server's machine may have more behind its address than what it shows to
// the internet, and so may the link's own. Looked up as the link itself does to
// call the server, by one lookup at a time for each name.
export class Kept {
  private readonly found = new Map<
    string,
    { at: number; is: Promise<Address[]> }
  >();
  private readonly o: {
    // By whom the link calls the server. Without its address nothing goes out.
    own: string;
    ranges: [string, number][];
    lookup?: ((host: string) => Promise<Address[]>) | undefined;
  };

  constructor(o: Kept["o"]) {
    this.o = o;
  }

  // server: what people call it, when it says so. A name nobody knows here
  // leads nowhere.
  async list(server?: string): Promise<BlockList> {
    const [own, known] = await Promise.all([
      this.of(this.o.own),
      server === undefined
        ? []
        : this.of(server).catch((error: unknown) => {
            if (isUnknown(error)) {
              return [];
            }
            throw error;
          }),
    ]);
    const all = [...own, ...known].map(({ address }): [string, number] => [
      address,
      family(address) === "ipv6" ? 128 : 32,
    ]);
    return blocks([...this.o.ranges, ...all]);
  }

  private async of(name: string): Promise<Address[]> {
    const before = this.found.get(name);
    if (before !== undefined && Date.now() - before.at < KEPT_MS) {
      return await before.is;
    }
    const is = (this.o.lookup ?? system)(name);
    this.found.set(name, { at: Date.now(), is });
    try {
      return await is;
    } catch (error) {
      this.found.delete(name);
      throw error;
    }
  }
}
