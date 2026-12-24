import { hostname } from "node:os";

// What the app's first screen (door.ts) needs of this computer: its keychain,
// its name, and the product's icon as dots for a page that loads nothing.
import { nativeImage, safeStorage } from "electron";

import type { Mark } from "./connect-page";
import type { DoorAction } from "./door";
import { thisDevice } from "./redeem";
import { ServerDoor } from "./server-door";

const MARK_SIDE = 144;
const FIELDS = ["about", "address", "code", "do", "email", "person"] as const;
const LONGEST = 1000;

// Linux without a keychain only scrambles: nothing is saved there.
export const sealsSafely = (): boolean =>
  safeStorage.isEncryptionAvailable() &&
  (process.platform !== "linux" ||
    safeStorage.getSelectedStorageBackend() !== "basic_text");

export const thisDoor = (origin: string): ServerDoor =>
  new ServerDoor(origin, thisDevice(hostname(), process.platform));

// What the page sent: only known fields, only text, of a sane size.
export function doorAction(sent: unknown): DoorAction {
  const fields: Partial<Record<string, unknown>> =
    typeof sent === "object" && sent !== null ? { ...sent } : {};
  return Object.fromEntries(
    FIELDS.flatMap((name) => {
      const value = fields[name];
      return typeof value === "string" ? [[name, value.slice(0, LONGEST)]] : [];
    })
  );
}

export function markOf(file: string): Mark | undefined {
  const icon = nativeImage.createFromPath(file);
  if (icon.isEmpty()) {
    return undefined;
  }
  const small = icon.resize({
    height: MARK_SIDE,
    quality: "best",
    width: MARK_SIDE,
  });
  const dots = small.toBitmap({ scaleFactor: 1 });
  // Blue, green, red and alpha here; red first on the page.
  for (let at = 0; at + 3 < dots.length; at += 4) {
    const blue = dots[at] ?? 0;
    dots[at] = dots[at + 2] ?? 0;
    dots[at + 2] = blue;
  }
  return { dots: dots.toString("base64"), side: MARK_SIDE };
}
