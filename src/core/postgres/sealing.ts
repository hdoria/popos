// How a secret an installation keeps is sealed (docs/adr/0010, 0011):
// AES-256-GCM under a key derived from the server's own (server.key), which
// never enters the database or its dump. Each kind of secret has a key of its
// own (`purpose`), and each seal is bound to the installation and to the place
// it is kept at, so a value copied anywhere else opens nowhere.
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

const VERSION = "v1";
const IV = 12;
const TAG = 16;

export interface Sealer {
  seal: (place: readonly string[], text: string) => string;
  // Undefined when it was not sealed here: another server key, another place,
  // or a changed value.
  open: (place: readonly string[], sealed: string) => string | undefined;
}

export function sealer(
  serverKey: Buffer,
  installationId: string,
  purpose: string
): Sealer {
  if (serverKey.length !== 32) {
    throw new Error("the server key must be 32 bytes");
  }
  const secret = Buffer.from(
    hkdfSync("sha256", serverKey, installationId, purpose, 32)
  );
  const bound = (place: readonly string[]): Buffer =>
    Buffer.from(JSON.stringify([VERSION, installationId, ...place]));
  const opened = (place: readonly string[], bytes: Buffer): string => {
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
      let text: string | undefined;
      if (version === VERSION && bytes.length > IV + TAG) {
        try {
          text = opened(place, bytes);
        } catch {
          text = undefined;
        }
      }
      return text;
    },
    seal(place, text) {
      const iv = randomBytes(IV);
      const cipher = createCipheriv("aes-256-gcm", secret, iv, {
        authTagLength: TAG,
      });
      cipher.setAAD(bound(place));
      const body = Buffer.concat([
        cipher.update(text, "utf-8"),
        cipher.final(),
      ]);
      const bytes = Buffer.concat([iv, cipher.getAuthTag(), body]);
      return `${VERSION}.${bytes.toString("base64")}`;
    },
  };
}
