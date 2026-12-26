// The heads of plain http, as the way out reads them (way-out.ts). Only heads:
// they are short, and what follows one goes by as it came. A parser of whole
// messages makes several objects for each piece of a body, and the code in a box
// and the sites choose how small the pieces are.
import type { Duplex } from "node:stream";

const HEAD_BYTES = 32_768;
// Of a head. Reading one takes as long as it has lines, more than bytes.
const MOST_LINES = 200;
const END = "\r\n\r\n";

// Up to the empty line, which it leaves out. What comes after goes back to be
// read, with nobody reading yet.
export async function headOf(from: Duplex): Promise<string> {
  // oxlint-disable-next-line promise/avoid-new -- one of several events
  return await new Promise((resolve, reject) => {
    // One, and only once something comes: a part has a cost of its own, however
    // short it is.
    let held: Buffer | undefined;
    let size = 0;
    const stop = (): void => {
      from.pause();
      from.off("data", more);
      from.off("end", over);
      from.off("close", over);
    };
    const over = (): void => {
      stop();
      reject(new Error("It ended in the middle of a head"));
    };
    const more = (part: Buffer): void => {
      held ??= Buffer.allocUnsafeSlow(HEAD_BYTES + END.length);
      const before = size;
      size += part.copy(held, size);
      // The empty line may have begun in the parts before.
      const near = Math.max(0, before - (END.length - 1));
      const found = held.subarray(near, size).indexOf(END);
      if (found === -1 && size < held.length) {
        return;
      }
      stop();
      if (found === -1) {
        reject(new Error("The head is too long"));
        return;
      }
      const end = near + found;
      const rest = part.subarray(end + END.length - before);
      if (rest.length > 0) {
        from.unshift(rest);
      }
      resolve(held.toString("latin1", 0, end));
    };
    from.on("data", more);
    from.on("end", over);
    from.on("close", over);
    if (from.destroyed || from.readableEnded) {
      over();
    } else {
      from.resume();
    }
  });
}

interface Line {
  name: string;
  value: string;
  whole: string;
}

// Undefined: too many lines, or one that isn't a header, which another program
// could read as something else.
const linesOf = (
  text: string
): { first: string; lines: Line[] } | undefined => {
  const [first = "", ...rest] = text.split("\r\n", MOST_LINES + 2);
  if (rest.length > MOST_LINES) {
    return undefined;
  }
  const lines: Line[] = [];
  for (const whole of rest) {
    const colon = whole.indexOf(":");
    const name = whole.slice(0, Math.max(0, colon)).toLowerCase();
    if (!/^[\w!#$%&'*+.^`|~-]+$/u.test(name)) {
      return undefined;
    }
    lines.push({ name, value: whole.slice(colon + 1).trim(), whole });
  }
  // oxlint-disable-next-line no-control-regex -- those are what it looks for
  return /[\0-\u0008\n-\u001F\u007F]/u.test(first + rest.join(""))
    ? undefined
    : { first, lines };
};

// Between two that talk to each other, never for the next one.
const HOP =
  /^(?:connection|keep-alive|proxy-.*|te|trailer|upgrade|http2-settings)$/u;

// One request for each connection, on both sides. A client that went on with
// the next one here would have it answered by the site of the first.
const headFrom = (first: string, lines: Line[], more: string[] = []): string =>
  [
    first,
    "Connection: close",
    ...more,
    ...lines.filter(({ name }) => !HOP.test(name)).map(({ whole }) => whole),
    "\r\n",
  ].join("\r\n");

export interface Asked {
  host: string;
  // Undefined: a line of its own to the place (CONNECT).
  plain?: {
    // Of the request, after its head. Infinity: until the call ends.
    body: number;
    // What the site is told.
    head: string;
    // It waits for a word before it sends the rest.
    waits: boolean;
  };
  port: number;
}

// Undefined: more than one length, or something else.
const bodyOf = (lines: Line[]): number | undefined => {
  if (lines.some(({ name }) => name === "transfer-encoding")) {
    return Infinity;
  }
  const said = new Set(
    lines
      .filter(({ name }) => name === "content-length")
      .map(({ value }) => value)
  );
  const [length = "0"] = said;
  return said.size > 1 || !/^\d{1,15}$/u.test(length)
    ? undefined
    : Number(length);
};

// Undefined: not a request to a proxy. The site is told the name that was asked
// about, from the address, and not the one the code wrote.
export function requestOf(text: string): Asked | undefined {
  const { first = "", lines = [] } = linesOf(text) ?? {};
  const { method, minor, target } =
    /^(?<method>\S+) (?<target>\S+) HTTP\/1\.(?<minor>[01])$/u.exec(first)
      ?.groups ?? {};
  if (method === undefined || target === undefined) {
    return undefined;
  }
  if (method === "CONNECT") {
    const { host = "", port = "" } =
      /^(?<host>.+):(?<port>\d{1,5})$/u.exec(target)?.groups ?? {};
    return { host, port: Number(port) };
  }
  const url = URL.canParse(target) ? new URL(target) : undefined;
  const body = bodyOf(lines);
  if (url?.protocol !== "http:" || body === undefined) {
    return undefined;
  }
  const head = headFrom(
    `${method} ${url.pathname}${url.search} HTTP/1.${minor}`,
    lines.filter(({ name }) => name !== "host" && name !== "expect"),
    [`Host: ${url.host}`]
  );
  const waits =
    minor === "1" &&
    lines.some(
      ({ name, value }) =>
        name === "expect" && value.toLowerCase() === "100-continue"
    );
  return {
    host: url.hostname,
    plain: { body, head, waits },
    port: url.port === "" ? 80 : Number(url.port),
  };
}

// What the code is told of a site's answer. "more": it only said that it is
// still there. Undefined: not an answer to a request.
export function answerOf(text: string): string | undefined {
  const { first = "", lines = [] } = linesOf(text) ?? {};
  const { said } =
    /^HTTP\/1\.[01] (?<said>\d{3})(?: .*)?$/u.exec(first)?.groups ?? {};
  const status = Number(said);
  if (status >= 200 && status <= 599) {
    return headFrom(first, lines);
  }
  return status >= 100 && status < 200 && status !== 101 ? "more" : undefined;
}
