// The cookie a browser keeps its key in. In a folder of an address (src/shared/base-path.ts) it has another
// name than at the root. A request gives a cookie's name and value, never its folder, and only by the name can
// the server tell a key made for the folder from one that a browser got while this server was at the root,
// which it also sends to whatever answers there now (folder-key.ts).
import type { IncomingMessage } from "node:http";

type Asked = Pick<IncomingMessage, "headers">;

const AT_ROOT = "tucano";
const IN_FOLDER = "tucano-folder";
// In the folder, between two requests, while the server finds out whether the key is at the root too.
const MOVING = "tucano-moving";

export const isKeyCookie = (name: string): boolean =>
  [AT_ROOT, IN_FOLDER, MOVING].includes(name);

export const keyCookieAt = (base: string): string =>
  base === "/" ? AT_ROOT : IN_FOLDER;

// A browser sends the cookie of the longest folder first.
const valuesOf = (req: Asked, name: string): string[] =>
  (req.headers.cookie ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${name}=`))
    .map((pair) => pair.slice(name.length + 1))
    .filter((value) => value !== "");

export const rootKeys = (req: Asked): string[] => valuesOf(req, AT_ROOT);
export const folderKey = (req: Asked): string | undefined =>
  valuesOf(req, IN_FOLDER)[0];
export const movingKey = (req: Asked): string | undefined =>
  valuesOf(req, MOVING)[0];

// The key a request signs in with. In a folder, one from before it had a name of its own still counts.
export const heldKey = (req: Asked, base: string): string | undefined =>
  (base === "/" ? undefined : (folderKey(req) ?? movingKey(req))) ??
  rootKeys(req)[0];

const YEAR = 31_536_000;
const cookie = (pair: string, path: string, age: number): string =>
  `${pair}; HttpOnly; SameSite=Lax; Path=${path}; Max-Age=${age}`;
const secured = (req: Asked, line: string): string =>
  req.headers["x-forwarded-proto"] === "https" ? `${line}; Secure` : line;

export const movingCookie = (req: Asked, key: string, base: string): string =>
  secured(req, cookie(`${MOVING}=${key}`, base, YEAR));
export const dropMovingKey = (req: Asked, base: string): string =>
  secured(req, cookie(`${MOVING}=`, base, 0));
// Takes a key's old cookie out of the browser.
export const dropRootKey = (req: Asked, path: string): string =>
  secured(req, cookie(`${AT_ROOT}=`, path, 0));
