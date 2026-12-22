// How an AI provider's key is kept (docs/adr/0010): AES-256-GCM under a key
// derived from the server's own (server.key), which never enters the database
// or its dump. The seal is bound to the installation, the provider and the
// row, so a value copied to another place opens nowhere.
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import type { AiProvider } from "../../shared/ai-providers";

const VERSION = "v1";
const IV = 12;
const TAG = 16;

export interface AiKeys {
  seal: (place: KeyPlace, key: string) => string;
  // Undefined when it was not sealed here: another server key, another row, or
  // a changed value.
  open: (place: KeyPlace, sealed: string) => string | undefined;
}

export interface KeyPlace {
  provider: AiProvider;
  row: string;
}

export function aiKeys(serverKey: Buffer, installationId: string): AiKeys {
  if (serverKey.length !== 32) {
    throw new Error("the server key must be 32 bytes");
  }
  const secret = Buffer.from(
    hkdfSync("sha256", serverKey, installationId, "ai provider keys v1", 32)
  );
  const bound = ({ provider, row }: KeyPlace): Buffer =>
    Buffer.from(JSON.stringify([VERSION, installationId, provider, row]));
  const opened = (place: KeyPlace, bytes: Buffer): string => {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      secret,
      bytes.subarray(0, IV),
      { authTagLength: TAG }
    );
    decipher.setAAD(bound(place));
    decipher.setAuthTag(bytes.subarray(IV, IV + TAG));
    return Buffer.concat([
      decipher.update(bytes.subarray(IV + TAG)),
      decipher.final(),
    ]).toString("utf-8");
  };
  return {
    open(place, sealed) {
      const [version, body] = sealed.split(".", 2);
      const bytes = Buffer.from(body ?? "", "base64");
      let key: string | undefined;
      if (version === VERSION && bytes.length > IV + TAG) {
        try {
          key = opened(place, bytes);
        } catch {
          key = undefined;
        }
      }
      return key;
    },
    seal(place, key) {
      const iv = randomBytes(IV);
      const cipher = createCipheriv("aes-256-gcm", secret, iv, {
        authTagLength: TAG,
      });
      cipher.setAAD(bound(place));
      const text = Buffer.concat([cipher.update(key, "utf-8"), cipher.final()]);
      const bytes = Buffer.concat([iv, cipher.getAuthTag(), text]);
      return `${VERSION}.${bytes.toString("base64")}`;
    },
  };
}
