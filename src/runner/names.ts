// The names of sites, which the code in a box chooses (way-out.ts).
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";

export interface Address {
  address: string;
  family: number;
}

const ASK_MS = 2000;
const TRIES = 2;
// How a name server says that it has no address for a name, and that it can't
// tell.
const NONE = ["ENODATA", "ENOTFOUND"];
const UNABLE = ["EREFUSED", "ESERVFAIL"];

const isOf = (error: unknown, codes: string[]): boolean =>
  error instanceof Error &&
  "code" in error &&
  typeof error.code === "string" &&
  codes.includes(error.code);

const addressesOf = (both: PromiseSettledResult<string[]>[]): Address[] =>
  both.flatMap((found) =>
    found.status === "fulfilled"
      ? found.value.map((address) => ({ address, family: isIP(address) }))
      : []
  );

// Never by the system's own lookup: it takes one of the few threads this whole
// program has, for as long as a server that never answers makes it wait, and the
// link's own calls need one.
export class Names {
  private readonly resolver = new Resolver({ timeout: ASK_MS, tries: TRIES });

  constructor(servers?: string[]) {
    if (servers !== undefined) {
      this.resolver.setServers(servers);
    }
  }

  private async both(host: string): Promise<PromiseSettledResult<string[]>[]> {
    return await Promise.allSettled([
      this.resolver.resolve4(host),
      this.resolver.resolve6(host),
    ]);
  }

  // Enough to go there.
  readonly find = async (host: string): Promise<Address[]> => {
    const both = await this.both(host);
    if (both.every(({ status }) => status === "rejected")) {
      throw new Error("Nobody knows the name");
    }
    return addressesOf(both);
  };

  // All there are, or none when that is what was said. Rejects when a part of
  // the answer didn't come, since whoever keeps away from them needs them all.
  // "unable": the name servers can tell nothing of it, as some say of a name
  // that only the machine's own list has.
  readonly all = async (host: string): Promise<Address[] | "unable"> => {
    const both = await this.both(host);
    if (
      both.every((one) => one.status === "rejected" && isOf(one.reason, UNABLE))
    ) {
      return "unable";
    }
    if (
      both.some((one) => one.status === "rejected" && !isOf(one.reason, NONE))
    ) {
      throw new Error("Nobody said where the name leads");
    }
    return addressesOf(both);
  };

  end(): void {
    this.resolver.cancel();
  }
}
