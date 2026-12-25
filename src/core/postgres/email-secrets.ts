// What signing in by email keeps under the server's own key (server.key, which
// never enters the database or its dump): the codes, the counters' names, a
// browser's proof that it signed in before, and the messages waiting to go. The
// key a device gets for its code or its invite comes from it too.
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

import { sealer } from "./sealing";
import type { Sealer } from "./sealing";

export interface EmailSecrets {
  codeHash: (id: string, code: string) => string;
  mark: (kind: string, ...parts: readonly string[]) => string;
  sealer: Sealer;
}

export function emailSecrets(
  serverKey: Buffer,
  installationId: string
): EmailSecrets {
  const secret = Buffer.from(
    hkdfSync("sha256", serverKey, installationId, "email codes v1", 32)
  );
  const mark = (kind: string, ...parts: readonly string[]): string =>
    createHmac("sha256", secret)
      .update(JSON.stringify([kind, ...parts]))
      .digest("base64url");
  return {
    codeHash: (id, code) => mark("code", id, code),
    mark,
    sealer: sealer(serverKey, installationId, "email outbox v1"),
  };
}

export function sameText(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}
