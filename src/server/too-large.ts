// Refuses a request whose body went past its limit (guard.ts, `body`).
//
// Closing the connection on someone who is still sending can lose the answer
// on its way (RFC 9112, 9.6): they'd hear of a dropped connection, and not that
// what they sent is too big. So the refusal goes out at once, and what is left
// of the body is read and thrown away before the connection closes.
import type {
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from "node:http";

import { BASE_HEADERS, body } from "./guard";

export type Rest = Readonly<{ bytes: number; ms: number }>;

// Reading on without an end would let anyone keep the server busy. Our own page
// sends no more than this in one call, and waits no longer for its answer
// (index.ts). Past either, the connection is cut.
export const REST: Rest = { bytes: 64 * 1024 * 1024, ms: 120_000 };

// The same for a form that anyone may send, before signing in. The longest of
// ours is a few KB, so this is room to be wrong by a lot and still hear it.
export const FORM_REST: Rest = { bytes: 256 * 1024, ms: 10_000 };

export function refuseTooLarge(
  req: IncomingMessage,
  res: ServerResponse,
  headers: OutgoingHttpHeaders,
  rest: Rest = REST
): void {
  if (res.headersSent) {
    return;
  }
  res.writeHead(413, {
    ...headers,
    connection: "close",
    "content-length": "0",
  });
  // All of it had arrived, or whoever sent it is gone.
  if (req.readableEnded || req.destroyed) {
    res.end();
    return;
  }
  res.flushHeaders();
  const late = setTimeout(() => {
    req.destroy();
  }, rest.ms);
  let left = rest.bytes;
  req.on("data", (piece: Buffer) => {
    left -= piece.length;
    if (left < 0) {
      req.destroy();
    }
  });
  // Once it ended, was cut or was given up. Ending the answer before that would
  // close the connection.
  req.once("close", () => {
    clearTimeout(late);
    res.end();
  });
}

// What was sent in a form that anyone may send, up to `max` bytes. Undefined
// past that: it is refused already, and there is nothing left to answer.
export async function formText(
  req: IncomingMessage,
  res: ServerResponse,
  max: number
): Promise<string | undefined> {
  try {
    return await body(req, max);
  } catch {
    // Or whoever sent it is gone, and nobody hears this.
    refuseTooLarge(req, res, BASE_HEADERS, FORM_REST);
    return undefined;
  }
}
