// How the server reaches a connector (docs/adr/0011). The address comes from a
// person or from another server's metadata, and the server's network is not
// theirs: loopback, private ranges, Docker's networks and the cloud's metadata
// stay out of reach. Every request resolves the name once, checks every
// address it gives, and connects to the one it checked, since a second lookup
// could answer differently (DNS rebinding). A redirect is never followed here:
// it goes back to the MCP client, which follows it only within the same origin
// and through this same check.
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { IncomingMessage, request as httpRequest } from "node:http";
import type { ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { RequestOptions } from "node:https";
import { BlockList, isIP, Socket } from "node:net";
import { Transform } from "node:stream";

import { blockedAddress } from "../../shared/net";

export const INTERNAL_ENV = "TUCANO_CONNECTOR_INTERNAL_ORIGINS";
// What one answer may weigh, counted as it arrives.
export const MAX_ANSWER_BYTES = 4_000_000;

export interface Address {
  address: string;
  family: number;
}
export type Resolve = (host: string) => Promise<Address[]>;
// The last say before a request goes, asked once the connection is open. It
// calls `go`, which hands the whole request to the connection before it
// returns, or doesn't, and then nothing goes.
export type Leave = (go: () => void) => Promise<void>;
export type RemoteFetch = (
  url: string | URL,
  init?: RequestInit & { leave?: Leave }
) => Promise<Response>;

// inside: the address belongs to the server's own network. insecure: not
// https. too-large: the answer passed its limit.
export type ReachProblem = "inside" | "insecure" | "too-large";

export class ReachError extends Error {
  override name = "ReachError";
  readonly problem: ReachProblem;
  constructor(problem: ReachProblem) {
    super(problem);
    this.problem = problem;
  }
}

const family = (ip: string): "ipv4" | "ipv6" =>
  isIP(ip) === 6 ? "ipv6" : "ipv4";

const blocks = (ranges: readonly (readonly [string, number])[]): BlockList => {
  const list = new BlockList();
  for (const [net, bits] of ranges) {
    list.addSubnet(net, bits, family(net));
  }
  return list;
};

// What blockedAddress leaves out: documentation and protocol ranges, tunnels,
// and every IPv6 address that is not global unicast.
const RESERVED = blocks([
  ["192.0.2.0", 24],
  // Azure's own, reached from every machine there.
  ["168.63.129.16", 32],
  ["192.88.99.0", 24],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
]);
const GLOBAL_V6 = blocks([["2000::", 3]]);
// Never reached, whatever the operator allows: the clouds' metadata (AWS,
// Google and most, Alibaba, Oracle, Azure), and the ranges that carry an IPv4
// address inside, where any of them could hide (NAT64, Teredo, 6to4).
const METADATA = blocks([
  ["100.100.100.200", 32],
  ["168.63.129.16", 32],
  ["169.254.0.0", 16],
  ["192.0.0.192", 32],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["2001::", 32],
  ["2002::", 16],
  ["fd00:ec2::", 32],
  ["fd20:ce::254", 128],
  ["fe80::", 10],
]);

export function publicAddress(ip: string): boolean {
  if (isIP(ip) === 0 || blockedAddress(ip) || RESERVED.check(ip, family(ip))) {
    return false;
  }
  return family(ip) === "ipv4" || GLOBAL_V6.check(ip, "ipv6");
}

const metadataAddress = (ip: string): boolean =>
  isIP(ip) === 0 ||
  METADATA.check(ip, family(ip)) ||
  // ::ffff:169.254.169.254 and the like.
  (family(ip) === "ipv6" && /^::ffff:/iu.test(ip));

// The company's own servers the operator lets connectors reach: whole origins,
// separated by commas, from the server's environment and nowhere else.
export function internalOrigins(value: string | undefined): string[] {
  const listed = (value ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o !== "");
  return listed.map((text) => {
    const url = URL.canParse(text) ? new URL(text) : undefined;
    const plain =
      url !== undefined &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      `${url.origin}/` === url.href;
    if (!plain) {
      throw new Error(
        `${INTERNAL_ENV} must list origins such as https://mcp.example.internal:8443, separated by commas`
      );
    }
    return url.origin;
  });
}

const defaultResolve: Resolve = async (host) =>
  await lookup(host, { all: true, order: "verbatim" });

const ignored = (): void => {
  // An emitter with nobody listening for its error would stop the process.
};

const hostOf = (at: URL): string => at.hostname.replaceAll(/^\[|\]$/gu, "");

// The MCP client sends text and forms, never a stream.
function bodyOf({ body }: RequestInit): string {
  if (body === undefined || body === null) {
    return "";
  }
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof URLSearchParams) {
    return body.toString();
  }
  throw new TypeError("a connector is sent text only");
}

// Node closes a request answered with 101 and says nothing else of it.
async function closed(req: ClientRequest): Promise<never> {
  await once(req, "close");
  throw Object.assign(new Error("no answer"), { code: "ECONNRESET" });
}

async function connected(req: ClientRequest, secure: boolean): Promise<void> {
  const said: unknown[] = await once(req, "socket");
  const socket = said.at(0);
  if (socket instanceof Socket) {
    await once(socket, secure ? "secureConnect" : "connect");
  }
}

// One request, straight to the checked address and never through a proxy, which
// would look the name up again on its own.
async function send(
  at: URL,
  to: Address,
  init: NonNullable<Parameters<RemoteFetch>[1]>
): Promise<IncomingMessage> {
  const host = hostOf(at);
  const toChecked: NonNullable<RequestOptions["lookup"]> = (
    _host,
    o,
    done
  ): void => {
    if (o.all === true) {
      done(null, [to]);
    } else {
      done(null, to.address, to.family);
    }
  };
  const options: RequestOptions = {
    agent: false,
    headers: Object.fromEntries(new Headers(init.headers)),
    hostname: host,
    lookup: toChecked,
    method: init.method ?? "GET",
    path: `${at.pathname}${at.search}`,
    port: at.port,
    protocol: at.protocol,
    ...(init.signal ? { signal: init.signal } : {}),
    ...(isIP(host) === 0 ? { servername: host } : {}),
  };
  const secure = at.protocol === "https:";
  const body = bodyOf(init);
  const req = (secure ? httpsRequest : httpRequest)(options);
  // Rejects with the request's error, a lookup's or an abort's included.
  const answered: Promise<unknown[]> = Promise.race([
    once(req, "response"),
    closed(req),
  ]);
  // A connection that fails after its answer began is told by the answer.
  req.on("error", ignored);
  if (init.leave === undefined) {
    req.end(body);
  } else {
    // It may also fail while nobody waits for the answer yet.
    answered.catch(ignored);
    await Promise.race([connected(req, secure), answered]);
    let gone = false;
    try {
      await init.leave(() => {
        if (req.destroyed) {
          throw new Error("the connection closed");
        }
        gone = true;
        req.end(body);
      });
    } finally {
      if (!gone) {
        req.destroy();
      }
    }
  }
  const said = await answered;
  const answer = said.at(0);
  if (!(answer instanceof IncomingMessage)) {
    throw new TypeError("no answer");
  }
  return answer;
}

const capped = (max: number): Transform => {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length;
      if (seen > max) {
        done(new ReachError("too-large"));
      } else {
        done(null, chunk);
      }
    },
  });
};

function webStream(body: Transform): ReadableStream<Uint8Array> {
  const chunks: AsyncIterator<Buffer, void> = body[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    cancel() {
      body.destroy();
    },
    async pull(controller) {
      const next = await chunks.next();
      if (next.done === true) {
        controller.close();
      } else {
        controller.enqueue(new Uint8Array(next.value));
      }
    },
  });
}

function answerOf(res: IncomingMessage, max: number): Response {
  const status = res.statusCode ?? 502;
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (value !== undefined) {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
  }
  // Nothing here asks for compression, so a small body cannot grow.
  const packed = (headers.get("content-encoding") ?? "identity") !== "identity";
  if (packed || Number(headers.get("content-length")) > max) {
    res.destroy();
    throw new ReachError("too-large");
  }
  if ([204, 205, 304].includes(status)) {
    res.resume();
    return new Response(null, { headers, status });
  }
  const body = capped(max);
  // Whoever reads the body hears of it; nobody may be reading.
  body.on("error", ignored);
  res.on("error", (error) => {
    body.destroy(error);
  });
  body.on("close", () => {
    res.destroy();
  });
  res.pipe(body);
  return new Response(webStream(body), {
    headers,
    status,
  });
}

// A lookup can't be aborted, so whoever waits for it stops waiting.
async function within<T>(
  work: Promise<T>,
  signal: AbortSignal | null | undefined
): Promise<T> {
  if (!signal) {
    return await work;
  }
  const settled = new AbortController();
  const stopped = async (): Promise<never> => {
    await once(signal, "abort", { signal: settled.signal });
    signal.throwIfAborted();
    throw new Error("aborted");
  };
  try {
    return await Promise.race([work, stopped()]);
  } finally {
    settled.abort();
  }
}

export interface ReachOptions {
  // Origins the operator allows on the inside (internalOrigins).
  internal?: readonly string[];
  maxBytes?: number;
  // For tests: the lookup, and which addresses count as public.
  isPublic?: (ip: string) => boolean;
  resolve?: Resolve;
}

export function remoteFetch(o: ReachOptions = {}): RemoteFetch {
  const resolve = o.resolve ?? defaultResolve;
  const isPublic = o.isPublic ?? publicAddress;
  const internal = new Set(o.internal);
  const max = o.maxBytes ?? MAX_ANSWER_BYTES;
  return async (url, init = {}) => {
    const at = new URL(url);
    const allowed = internal.has(at.origin);
    if (at.protocol !== "https:" && !allowed) {
      throw new ReachError("insecure");
    }
    if (at.username !== "" || at.password !== "") {
      throw new ReachError("insecure");
    }
    const { signal } = init;
    signal?.throwIfAborted();
    const host = hostOf(at);
    const found =
      isIP(host) === 0
        ? await within(resolve(host), signal)
        : [{ address: host, family: isIP(host) }];
    const [to] = found;
    const fine = allowed
      ? found.every((a) => !metadataAddress(a.address))
      : found.every((a) => isPublic(a.address));
    if (to === undefined || !fine) {
      throw new ReachError("inside");
    }
    return answerOf(await send(at, to, init), max);
  };
}

// The way to one connector. What it names on its own (who signs people in,
// where to trade a code) reaches the company's network only when the connector
// is there itself: one outside would choose where this server knocks inside.
export function reachFrom(
  url: string,
  o: { fetch: RemoteFetch; internal: readonly string[] }
): { fetch: RemoteFetch; internal: readonly string[] } {
  const { fetch, internal } = o;
  if (internal.includes(new URL(url).origin)) {
    return { fetch, internal };
  }
  return {
    fetch: async (at, init) => {
      if (internal.includes(new URL(at).origin)) {
        throw new ReachError("inside");
      }
      return await fetch(at, init);
    },
    internal: [],
  };
}
