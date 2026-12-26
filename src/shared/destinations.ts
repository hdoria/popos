// Where agents may reach outside this installation (docs/postgres-destinations.md): the rule the owner and
// administrators set, how an address is compared with it, and the limits both sides keep. Pure, so that the
// server and its page reader decide by the same words.
//
// What is compared is the name in the address, before anyone looks it up. What a name leads to is the network's
// own check (src/core/remote-mcp/reach.ts, src/core/safe-fetch.ts), which this one never replaces.
export const DESTINATION_LIMITS = {
  domains: 200,
  // The longest name DNS takes, with "*." before it and a port after.
  length: 262,
} as const;

export interface DestinationRules {
  // False: any address, as in an installation where nobody set this.
  // True: only `domains`, so with none of them nothing goes out.
  restricted: boolean;
  // As destinationOf writes them.
  domains: string[];
  // Goes up with each change, so that nobody saves over one they did not see.
  revision: number;
}

export const ANY_DESTINATION: DestinationRules = {
  domains: [],
  restricted: false,
  revision: 0,
};

const TYPED =
  /^(?<below>\*\.)?(?<host>\[[\d.:a-f]+\]|[^*:[\]]+)(?::(?<port>\d{1,5}))?$/iu;
const NAME = /^(?:[\w-]+\.)*[\w-]+$/u;
const IPV4 = /^\d+(?:\.\d+){3}$/u;
const KEPT = /^(?<below>\*\.)?(?<host>.+?)(?::(?<port>\d+))?$/u;
const USUAL: Record<string, string> = { "http:": "80", "https:": "443" };

// A name with the root's dot at its end is the same name.
const hostIn = (url: URL): string => url.hostname.replace(/\.$/u, "");

// A domain as typed, written the one way it is kept and compared: lower case, an international name in its ASCII
// form, an address in its usual one. A whole address pasted leaves only where it is. Undefined: not one.
//
// - example.com: that name alone, on the usual port.
// - *.example.com: every name below it, and not itself.
// - example.com:8443: that port and no other.
export function destinationOf(typed: string): string | undefined {
  const [place = ""] = typed
    .trim()
    .replace(/^https?:\/\//iu, "")
    .split(/[#/?]/u);
  const { below = "", host = "", port } = TYPED.exec(place)?.groups ?? {};
  // A user name, an escape, a space or a backslash is read in more than one way.
  if (/[%\\@\s]/u.test(place) || !URL.canParse(`http://${host}/`)) {
    return undefined;
  }
  const name = hostIn(new URL(`http://${host}/`));
  const address = name.startsWith("[") || IPV4.test(name);
  // Below an address there is nothing, and "*.com" would be half of the internet.
  const vague = below !== "" && (address || !name.includes("."));
  const wrongPort =
    port !== undefined && (Number(port) === 0 || Number(port) > 65_535);
  if (vague || wrongPort || !(address || NAME.test(name))) {
    return undefined;
  }
  const kept = `${below}${name}${port === undefined ? "" : `:${Number(port)}`}`;
  return kept.length > DESTINATION_LIMITS.length ? undefined : kept;
}

// Where an address is: its name, and its port when it isn't the usual one. What a refusal says and the history
// keeps: never the path or what comes after it, which may carry a secret, nor a name longer than any real one.
export const placeOf = (url: URL): string => {
  const place = hostIn(url) + (url.port === "" ? "" : `:${url.port}`);
  return place.slice(0, DESTINATION_LIMITS.length);
};

function covers(domain: string, url: URL): boolean {
  const { below, host = "", port } = KEPT.exec(domain)?.groups ?? {};
  const name = hostIn(url);
  const samePort =
    port === undefined
      ? url.port === ""
      : (url.port === "" ? USUAL[url.protocol] : url.port) === port;
  return (
    samePort &&
    (below === undefined ? name === host : name.endsWith(`.${host}`))
  );
}

export const mayReach = (
  { domains, restricted }: Pick<DestinationRules, "domains" | "restricted">,
  url: URL
): boolean => !restricted || domains.some((d) => covers(d, url));

// Of the places a page came from, the first the list leaves out: `url`, which was asked for, or one it led to on the
// way (`led`, by their origins). Undefined: none.
export const leftOut = (
  rules: DestinationRules,
  url: URL,
  led: readonly string[] = []
): string | undefined => {
  const out = [url, ...led.map((origin) => new URL(origin))].find(
    (at) => !mayReach(rules, at)
  );
  return out && placeOf(out);
};
