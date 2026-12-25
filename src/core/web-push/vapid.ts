// How this server says who it is to a push service (RFC 8292): a key pair of
// its own, that the browser ties its subscription to, and a short signed note
// with each message. The pair comes from the server's own key (server.key), so
// there is nothing more to keep, and it is the same after a restart or a
// restore.
import {
  createECDH,
  createHmac,
  createPrivateKey,
  hkdfSync,
  sign,
} from "node:crypto";
import type { KeyObject } from "node:crypto";

import { CURVE } from "./encrypt";

// The order of P-256: a private key is a number from 1 to one less than it.
const ORDER =
  0xff_ff_ff_ff_00_00_00_00_ff_ff_ff_ff_ff_ff_ff_ff_bc_e6_fa_ad_a7_17_9e_84_f3_b9_ca_c2_fc_63_25_51n;
const HOURS_12 = 12 * 60 * 60 * 1000;

const base64 = (value: Buffer | string): string =>
  Buffer.from(value).toString("base64url");

// 48 bytes brought down to the range leave no value likelier than another.
function privateNumber(serverKey: Buffer, installationId: string): Buffer {
  const wide = hkdfSync(
    "sha256",
    serverKey,
    installationId,
    "web push key v1",
    48
  );
  const number =
    (BigInt(`0x${Buffer.from(wide).toString("hex")}`) % (ORDER - 1n)) + 1n;
  return Buffer.from(number.toString(16).padStart(64, "0"), "hex");
}

export class PushIdentity {
  // What a browser is given to subscribe with.
  readonly publicKey: string;
  readonly #key: KeyObject;
  readonly #site: string | undefined;
  readonly #topics: Buffer;

  // `site`: the address people open, for a push service to know whose server
  // this is. None when only this machine answers there: Apple's takes no
  // message that says `localhost`, and takes one that says nothing.
  constructor(
    serverKey: Buffer,
    installationId: string,
    site: string | undefined
  ) {
    if (serverKey.length !== 32) {
      throw new Error("the server key must be 32 bytes");
    }
    const pair = createECDH(CURVE);
    const secret = privateNumber(serverKey, installationId);
    pair.setPrivateKey(secret);
    const point = pair.getPublicKey();
    this.publicKey = base64(point);
    this.#key = createPrivateKey({
      format: "jwk",
      key: {
        crv: "P-256",
        d: base64(secret),
        kty: "EC",
        x: base64(point.subarray(1, 33)),
        y: base64(point.subarray(33)),
      },
    });
    this.#site = site;
    this.#topics = Buffer.from(
      hkdfSync("sha256", serverKey, installationId, "web push topic v1", 32)
    );
  }

  // The header of one message: good only at that service, for half a day.
  authorization(endpoint: string, now: number): string {
    const header = base64(JSON.stringify({ alg: "ES256", typ: "JWT" }));
    const claims = base64(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor((now + HOURS_12) / 1000),
        ...(this.#site === undefined ? {} : { sub: this.#site }),
      })
    );
    const signed = sign("sha256", Buffer.from(`${header}.${claims}`), {
      dsaEncoding: "ieee-p1363",
      key: this.#key,
    });
    return `vapid t=${header}.${claims}.${base64(signed)}, k=${this.publicKey}`;
  }

  // What tells a service that a message takes the place of one still waiting
  // for the same device. It reads as noise, and no two devices share one.
  topic(endpoint: string, tag: string): string {
    return createHmac("sha256", this.#topics)
      .update(JSON.stringify([endpoint, tag]))
      .digest("base64url")
      .slice(0, 32);
  }
}
