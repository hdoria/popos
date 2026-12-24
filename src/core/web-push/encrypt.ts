// A message for one browser, so that only it can read it (RFC 8291, in the
// aes128gcm form of RFC 8188): the push service that carries it sees bytes.
import {
  createCipheriv,
  createECDH,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const CURVE = "prime256v1";
const PUBLIC_KEY = 65;
const AUTH = 16;
const SALT = 16;
const TAG = 16;
const RECORD = 4096;
// Every message goes out as long as this, or a multiple: its length says
// nothing about what it holds.
const BLOCK = 1024;
// What every push service takes (RFC 8030, section 7.2).
const MOST = 4096;
const HEADER = SALT + 4 + 1 + PUBLIC_KEY;

// What a browser gives with its subscription.
export interface PushKeys {
  auth: string;
  p256dh: string;
}

// What only a test sets, to repeat a message already known.
export interface Fixed {
  pad: boolean;
  privateKey: Buffer;
  salt: Buffer;
}

const bytes = (text: string): Buffer => Buffer.from(text, "base64url");

// The point has to be one of the curve's, as a browser's is: anything else
// would only fail later, at each message.
function onCurve(publicKey: Buffer): boolean {
  const mine = createECDH(CURVE);
  mine.generateKeys();
  try {
    mine.computeSecret(publicKey);
    return true;
  } catch {
    return false;
  }
}

const same = (text: string, value: Buffer): boolean => {
  const again = Buffer.from(value.toString("base64url"));
  const given = Buffer.from(text.replace(/[=]+$/u, ""));
  return again.length === given.length && timingSafeEqual(again, given);
};

export function areKeys({ auth, p256dh }: PushKeys): boolean {
  const secret = bytes(auth);
  const publicKey = bytes(p256dh);
  return (
    same(auth, secret) &&
    same(p256dh, publicKey) &&
    secret.length === AUTH &&
    publicKey.length === PUBLIC_KEY &&
    publicKey[0] === 4 &&
    onCurve(publicKey)
  );
}

const derived = (
  secret: Buffer,
  salt: Buffer,
  info: Buffer | string,
  length: number
): Buffer => Buffer.from(hkdfSync("sha256", secret, salt, info, length));

// The text and the byte that ends it, up to a whole number of blocks.
function padded(text: Buffer): Buffer {
  const room = Math.ceil((text.length + 1) / BLOCK) * BLOCK;
  const whole = Buffer.alloc(Math.min(room, MOST - HEADER - TAG));
  if (text.length + 1 > whole.length) {
    throw new Error("a push message this long is refused by the services");
  }
  text.copy(whole);
  whole[text.length] = 2;
  return whole;
}

export function encrypted(
  text: string,
  { auth, p256dh }: PushKeys,
  fixed?: Fixed
): Buffer {
  const theirs = bytes(p256dh);
  const pair = createECDH(CURVE);
  if (fixed === undefined) {
    pair.generateKeys();
  } else {
    pair.setPrivateKey(fixed.privateKey);
  }
  const ours = pair.getPublicKey();
  const salt = fixed?.salt ?? randomBytes(SALT);
  const shared = derived(
    pair.computeSecret(theirs),
    bytes(auth),
    Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]),
    32
  );
  const cipher = createCipheriv(
    "aes-128-gcm",
    derived(shared, salt, "Content-Encoding: aes128gcm\0", 16),
    derived(shared, salt, "Content-Encoding: nonce\0", 12),
    { authTagLength: TAG }
  );
  const plain = Buffer.from(text, "utf-8");
  const record =
    fixed?.pad === false
      ? Buffer.concat([plain, Buffer.from([2])])
      : padded(plain);
  const size = Buffer.alloc(5);
  size.writeUInt32BE(RECORD, 0);
  size.writeUInt8(ours.length, 4);
  return Buffer.concat([
    salt,
    size,
    ours,
    cipher.update(record),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}
