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

// Reading on without an end would let anyone keep the server busy. Our own page
// sends no more than this in one call (index.ts), and a minute is enough for it
// at 9 Mbit/s. Past either, the connection is cut.
const REST = { bytes: 64 * 1024 * 1024, ms: 60_000 };

export function refuseTooLarge(
  req: IncomingMessage,
  res: ServerResponse,
  headers: OutgoingHttpHeaders,
  rest: Readonly<{ bytes: number; ms: number }> = REST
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
