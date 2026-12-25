// A TURN client that asks for what no browser would, to see what a relay of
// LiveKit's refuses. Over TLS, as browsers reach it (deploy/calls-turn.yaml).
import { createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:tls";
import type { TLSSocket } from "node:tls";

const COOKIE = 0x21_12_a4_42;
const METHOD = { allocate: 0x00_03, permit: 0x00_08, send: 0x00_16 };
const FIELD = {
  data: 0x00_13,
  error: 0x00_09,
  integrity: 0x00_08,
  nonce: 0x00_15,
  peer: 0x00_12,
  realm: 0x00_14,
  transport: 0x00_19,
  user: 0x00_06,
};
const UDP = 17;
const TCP = 6;

export interface TurnKey {
  credential: string;
  username: string;
}

const field = (type: number, value: Buffer): Buffer => {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(value.length, 2);
  return Buffer.concat([
    head,
    value,
    Buffer.alloc((4 - (value.length % 4)) % 4),
  ]);
};

const header = (type: number, length: number, id: Buffer): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(length, 2);
  head.writeUInt32BE(COOKIE, 4);
  return Buffer.concat([head, id]);
};

const peer = (ip: string, port: number): Buffer => {
  const value = Buffer.alloc(8);
  value.writeUInt8(1, 1);
  // oxlint-disable-next-line no-bitwise -- as the protocol hides an address
  value.writeUInt16BE(port ^ (COOKIE >>> 16), 2);
  const mask = Buffer.alloc(4);
  mask.writeUInt32BE(COOKIE, 0);
  for (const [i, part] of ip.split(".").entries()) {
    // oxlint-disable-next-line no-bitwise -- the same
    value.writeUInt8(Number(part) ^ mask.readUInt8(i), 4 + i);
  }
  return field(FIELD.peer, value);
};

const fieldsOf = (message: Buffer): Map<number, Buffer> => {
  const found = new Map<number, Buffer>();
  let at = 20;
  while (at + 4 <= message.length) {
    const size = message.readUInt16BE(at + 2);
    found.set(
      message.readUInt16BE(at),
      message.subarray(at + 4, at + 4 + size)
    );
    at += 4 + size + ((4 - (size % 4)) % 4);
  }
  return found;
};

export class TurnClient {
  private readonly socket: TLSSocket;
  private realm = Buffer.alloc(0);
  private nonce = Buffer.alloc(0);

  private constructor(socket: TLSSocket) {
    this.socket = socket;
  }

  static async open(
    host: string,
    domain: string,
    ca: string
  ): Promise<TurnClient> {
    const socket = connect({ ca, host, port: 443, servername: domain });
    await once(socket, "secureConnect", { signal: AbortSignal.timeout(5000) });
    return new TurnClient(socket);
  }

  close(): void {
    this.socket.destroy();
  }

  // The error it was refused with, or 0.
  private async ask(
    method: number,
    fields: Buffer[],
    key?: TurnKey
  ): Promise<number> {
    const id = randomBytes(12);
    const body = Buffer.concat(
      key === undefined
        ? fields
        : [
            ...fields,
            field(FIELD.user, Buffer.from(key.username)),
            field(FIELD.realm, this.realm),
            field(FIELD.nonce, this.nonce),
          ]
    );
    let message = Buffer.concat([header(method, body.length, id), body]);
    if (key !== undefined) {
      const secret = createHash("md5")
        .update(`${key.username}:${this.realm.toString()}:${key.credential}`)
        .digest();
      const sum = createHmac("sha1", secret)
        .update(Buffer.concat([header(method, body.length + 24, id), body]))
        .digest();
      message = Buffer.concat([
        header(method, body.length + 24, id),
        body,
        field(FIELD.integrity, sum),
      ]);
    }
    this.socket.write(message);
    const heard: unknown[] = await once(this.socket, "data", {
      signal: AbortSignal.timeout(5000),
    });
    const answer = heard.at(0);
    if (!(answer instanceof Buffer) || !answer.subarray(8, 20).equals(id)) {
      throw new Error("TURN answered something else");
    }
    const found = fieldsOf(answer);
    this.realm = Buffer.from(found.get(FIELD.realm) ?? this.realm);
    this.nonce = Buffer.from(found.get(FIELD.nonce) ?? this.nonce);
    const error = found.get(FIELD.error);
    return error ? error.readUInt8(2) * 100 + error.readUInt8(3) : 0;
  }

  // First without the key, as every client does, to learn the realm.
  async allocate(key?: TurnKey, transport = UDP): Promise<number> {
    const wanted = [field(FIELD.transport, Buffer.from([transport, 0, 0, 0]))];
    const refused = await this.ask(METHOD.allocate, wanted);
    return key === undefined
      ? refused
      : await this.ask(METHOD.allocate, wanted, key);
  }

  async allocateTcp(key: TurnKey): Promise<number> {
    return await this.allocate(key, TCP);
  }

  async permit(ip: string, key: TurnKey): Promise<number> {
    return await this.ask(METHOD.permit, [peer(ip, 0)], key);
  }

  // Nothing says whether it went.
  send(ip: string, port: number, text: string): void {
    const body = Buffer.concat([
      peer(ip, port),
      field(FIELD.data, Buffer.from(text)),
    ]);
    this.socket.write(
      Buffer.concat([header(METHOD.send, body.length, randomBytes(12)), body])
    );
  }
}
