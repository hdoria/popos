// The names of sites, which the code in a box chooses (way-out.ts).
import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";

export interface Address {
  address: string;
  family: number;
}

const ASK_MS = 2000;
const TRIES = 2;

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

  readonly find = async (host: string): Promise<Address[]> => {
    const [v4, v6] = await Promise.allSettled([
      this.resolver.resolve4(host),
      this.resolver.resolve6(host),
    ]);
    if (v4.status === "rejected" && v6.status === "rejected") {
      throw new Error("Nobody knows the name");
    }
    return [v4, v6].flatMap((found) =>
      found.status === "fulfilled"
        ? found.value.map((address) => ({ address, family: isIP(address) }))
        : []
    );
  };

  end(): void {
    this.resolver.cancel();
  }
}
