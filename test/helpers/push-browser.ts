// A browser as a push service sees it: its keys, and reading what comes for it
// (RFC 8291, section 3.4), written apart from what sends (src/core/web-push).
import {
  createDecipheriv,
  createECDH,
  hkdfSync,
  randomBytes,
} from "node:crypto";

const derive = (
  secret: Buffer,
  salt: Buffer,
  info: Buffer | string,
  length: number
): Buffer => Buffer.from(hkdfSync("sha256", secret, salt, info, length));

export interface PushBrowser {
  keys: { auth: string; p256dh: string };
  // The words of a message for it; anyone else's doesn't open.
  read: (message: Buffer) => string;
}

export function pushBrowser(): PushBrowser {
  const pair = createECDH("prime256v1");
  const publicKey = pair.generateKeys();
  const auth = randomBytes(16);
  return {
    keys: {
      auth: auth.toString("base64url"),
      p256dh: publicKey.toString("base64url"),
    },
    read: (message) => {
      const salt = message.subarray(0, 16);
      const theirs = message.subarray(21, 86);
      const body = message.subarray(86);
      const shared = derive(
        pair.computeSecret(theirs),
        auth,
        Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, theirs]),
        32
      );
      const cipher = createDecipheriv(
        "aes-128-gcm",
        derive(shared, salt, "Content-Encoding: aes128gcm\0", 16),
        derive(shared, salt, "Content-Encoding: nonce\0", 12),
        { authTagLength: 16 }
      );
      cipher.setAuthTag(body.subarray(-16));
      const plain = Buffer.concat([
        cipher.update(body.subarray(0, -16)),
        cipher.final(),
      ]);
      return plain.subarray(0, plain.lastIndexOf(2)).toString("utf-8");
    },
  };
}
