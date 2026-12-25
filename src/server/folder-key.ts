// A server that moved from the root of an address into a folder of it (TUCANO_URL, src/shared/base-path.ts).
// The browsers signed in before the move keep their key in a cookie for the whole host, so they hand it to
// whatever answers at the root now, for the year it lasts. As each one opens the page in the folder, its key is
// changed for another, kept in the folder alone, and the old one ends:
//
// 1. The page goes out with a new key for the same device. The old one still opens the installation, since an
//    answer can get lost on the way, and nobody may be signed out by that.
// 2. The next request brings both, which proves that the browser has the new one. The old key ends, and its
//    cookie goes. The page asks for its bridge (/tucano-web.js) right away, so this takes one opening.
//
// The new key comes from the old one and the server's own key, so asking twice, from two tabs or by a program
// that keeps no cookies, makes one device and not many. The old key alone doesn't tell it. Whoever took the old
// one can still ask for it until that ends, as they could pair a device of their own.
//
// Another Tucano at the root keeps its key under the same name. That one opens nothing here and is left alone.
import { createHmac, hkdfSync } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { deviceIdOf } from "../core/postgres/devices";
import type { PostgresDevices } from "../core/postgres/devices";
import { dropRootKey, folderKey, rootKeys } from "./key-cookie";
import { cookieFor } from "./pair-http";

export interface FolderKeys {
  base: string;
  // Ends what a device still has open (PostgresChatPages.closeDevice).
  closeDevice: (personId: string, device: string) => void;
  devices: Pick<PostgresDevices, "remove">;
  // A change that failed. The page opens all the same, and the next opening tries again.
  failed: (error: unknown) => void;
  // renewKey (src/core/postgres/device-keys.ts).
  renew: (key: string, next: string) => Promise<boolean>;
  // From folderSecret.
  secret: Buffer;
  // The person a key opens this installation for, or "ended" for one that did before.
  whose: (key: string) => Promise<{ id: string } | "ended" | undefined>;
}

export const folderSecret = (
  serverKey: Buffer,
  installationId: string
): Buffer =>
  Buffer.from(
    hkdfSync("sha256", serverKey, installationId, "folder keys v1", 32)
  );

const nextKey = (secret: Buffer, key: string): string =>
  `p_${createHmac("sha256", secret).update(key).digest("base64url")}`;

// Whether this key was of this installation. It opens nothing from here on.
async function end(o: FolderKeys, key: string): Promise<boolean> {
  const device = deviceIdOf(key);
  const person = device === undefined ? undefined : await o.whose(key);
  if (device === undefined || person === undefined) {
    return false;
  }
  if (person !== "ended") {
    await o.devices.remove(person.id, device);
    o.closeDevice(person.id, device);
  }
  return true;
}

// The cookies to set on a page for whoever is signed in. None, almost always.
export async function folderKeyCookies(
  o: FolderKeys,
  req: Pick<IncomingMessage, "headers">
): Promise<string[]> {
  const before = rootKeys(req);
  const [first] = before;
  if (o.base === "/" || first === undefined) {
    return [];
  }
  if (folderKey(req) === undefined) {
    const next = nextKey(o.secret, first);
    return (await o.renew(first, next)) ? [cookieFor(req, next, o.base)] : [];
  }
  const ours: boolean[] = [];
  for (const key of before) {
    // oxlint-disable-next-line no-await-in-loop -- one or two, and the same key may be there twice
    ours.push(await end(o, key));
  }
  if (!ours.includes(true)) {
    return [];
  }
  const secure = req.headers["x-forwarded-proto"] === "https";
  // The last one is the root's. When that is another system's, only the folder's goes.
  return [o.base, ...(ours.at(-1) === true ? ["/"] : [])].map((path) =>
    dropRootKey(path, secure)
  );
}

// The page and its bridge, the two requests of an opening.
const OPENING = new Set(["/", "/index.html", "/tucano-web.js"]);

export async function changeFolderKey(
  o: FolderKeys,
  req: Pick<IncomingMessage, "headers" | "method">,
  res: Pick<ServerResponse, "setHeader">,
  path: string
): Promise<void> {
  if (req.method !== "GET" || !OPENING.has(path)) {
    return;
  }
  try {
    const cookies = await folderKeyCookies(o, req);
    if (cookies.length > 0) {
      res.setHeader("set-cookie", cookies);
    }
  } catch (error) {
    o.failed(error);
  }
}
