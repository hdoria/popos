// A server that moved from the root of an address into a folder of it (TUCANO_URL, src/shared/base-path.ts).
// The browsers signed in before the move keep their key in a cookie for the whole host, so they hand it to
// whatever answers at the root now, for the year it lasts. As each one opens the page in the folder, its key is
// changed for another, kept in the folder alone, and the old one ends. The three requests of an opening do it:
//
// 1. The page. Its key goes into a cookie of the folder with a name for the way, and out of any old one kept
//    there. Nothing else changes, so a browser that gets here by another address goes on as it was.
// 2. The bridge (/tucano-web.js). A key that still comes under the root's name is at the root: the browser gets a
//    new one for the same device, under the folder's name. The old one still opens the installation, since an
//    answer can get lost on the way, and nobody may be signed out by that. A key that was only in the folder
//    gets the folder's name and stays.
// 3. The events. The browser has the new key: the old one ends, and its cookie goes.
//
// The page never writes the folder's cookie. Its answer may come late, after another tab went through all three,
// and would put a key that ended over the new one.
//
// The new key comes from the old one and the server's own key, so two tabs that ask at once get the same. The
// old key alone doesn't tell it. Whoever took the old one can still ask for it until that ends, as they could
// pair a device of their own.
//
// Another Tucano at the root keeps its key under the same name. That one opens nothing here and is left alone.
import { createHmac, hkdfSync } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { deviceIdOf } from "../core/postgres/devices";
import type { PostgresDevices } from "../core/postgres/devices";
import {
  dropMovingKey,
  dropRootKey,
  folderKey,
  movingCookie,
  movingKey,
  rootKeys,
} from "./key-cookie";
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

// The cookies to set for whoever is signed in. None, almost always.
export async function folderKeyCookies(
  o: FolderKeys,
  req: Pick<IncomingMessage, "headers">
): Promise<string[]> {
  if (o.base === "/") {
    return [];
  }
  const old = rootKeys(req);
  const [first] = old;
  const moving = movingKey(req);
  const held = folderKey(req) ?? moving;
  if (held === undefined) {
    return first === undefined
      ? []
      : [movingCookie(req, first, o.base), dropRootKey(req, o.base)];
  }
  const cookies: string[] = [];
  if (moving !== undefined) {
    cookies.push(dropMovingKey(req, o.base));
    if (folderKey(req) === undefined && !old.includes(moving)) {
      cookies.push(cookieFor(req, moving, o.base));
    }
  }
  const over: string[] = [];
  for (const key of new Set(old)) {
    const next = nextKey(o.secret, key);
    // oxlint-disable-next-line no-await-in-loop -- there is one, or two when another Tucano is at the root
    if (key === held && (await o.renew(key, next))) {
      cookies.push(cookieFor(req, next, o.base));
      // The browser has another key, or its new one was disconnected since: this one is the same device.
      // oxlint-disable-next-line no-await-in-loop -- the same
    } else if (await end(o, key)) {
      over.push(key);
    }
  }
  if (over.length > 0) {
    cookies.push(dropRootKey(req, o.base));
  }
  // The root's comes last. Another Tucano's there isn't ours to drop, when it was the folder's that ended.
  if (over.includes(old.at(-1) ?? "")) {
    cookies.push(dropRootKey(req, "/"));
  }
  return cookies;
}

const OPENING = new Set(["/", "/index.html", "/tucano-web.js", "/events"]);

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
