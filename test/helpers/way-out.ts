// What a program's one way out (src/core/engines/outlet.ts) says when it is
// asked to lead somewhere.
import { once } from "node:events";
import { IncomingMessage, request } from "node:http";

export async function ledTo(
  outlet: string,
  to: string
): Promise<number | undefined> {
  const tunnel = request(outlet, { method: "CONNECT", path: to });
  tunnel.end();
  const said: unknown[] = await once(tunnel, "connect");
  const [res] = said;
  return res instanceof IncomingMessage ? res.statusCode : undefined;
}
