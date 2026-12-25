// The way in through port 443, for networks that let nothing else out: what its
// name and its relay may be, and whether it answers (deploy/calls-turn.yaml).
import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { connect as connectPlain, isIPv4 } from "node:net";
import { connect } from "node:tls";

export interface Names {
  v4: string[];
  v6: string[];
}

const none = (error: unknown): string[] => {
  const code =
    error instanceof Error && "code" in error ? String(error.code) : "";
  if (code === "ENODATA" || code === "ENOTFOUND") {
    return [];
  }
  throw new Error(`DNS didn't answer (${code || "unknown"})`, { cause: error });
};

export const lookUp = async (
  name: string,
  resolver = new Resolver({ timeout: 3000, tries: 2 })
): Promise<Names> => {
  const [v4, v6] = await Promise.all([
    resolver.resolve4(name).catch(none),
    resolver.resolve6(name).catch(none),
  ]);
  return { v4, v6 };
};

export function checkTurnDomain(name: string): string {
  if (
    name.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/u.test(
      name
    )
  ) {
    throw new Error(
      `--turn-domain must be a host name in lower case, such as turn.example.com, not "${name}"`
    );
  }
  return name;
}

// Asked before anything starts: an authority that can't find this host counts the
// failures, and stops answering after a few.
export function checkNames(name: string, publicIp: string, found: Names): void {
  const [first] = found.v4;
  if (found.v4.length !== 1 || first !== publicIp || found.v6.length > 0) {
    const all = [...found.v4, ...found.v6];
    throw new Error(
      `${name} must lead to ${publicIp} alone, and leads to ${all.length === 0 ? "nothing" : all.join(" and ")}. It needs one DNS record, "A ${name} ${publicIp}", with no proxy in front of it and no AAAA`
    );
  }
}

// Whether some program already listens there, on any of this host's addresses.
// Asked by connecting, since only root may try to listen on 443 itself.
export async function portTaken(
  addresses: readonly string[],
  port = 443
): Promise<boolean> {
  const answers = await Promise.all(
    addresses
      .filter((address) => isIPv4(address))
      .map(async (host) => {
        const socket = connectPlain({ host, port });
        try {
          await once(socket, "connect", { signal: AbortSignal.timeout(1000) });
          return true;
        } catch {
          return false;
        } finally {
          socket.destroy();
        }
      })
  );
  return answers.includes(true);
}

// Every IPv4 address but one, in blocks: the other half of each half that has it.
export function everyoneBut(ip: string): string[] {
  const own = ip.split(".").reduce((all, part) => all * 256 + Number(part), 0);
  return Array.from({ length: 32 }, (_, i) => {
    const size = 2 ** (31 - i);
    const start = Math.floor(own / size) * size;
    const other =
      Math.floor(own / size) % 2 === 0 ? start + size : start - size;
    const parts = [24, 16, 8, 0].map((by) => Math.floor(other / 2 ** by) % 256);
    return `${parts.join(".")}/${i + 1}`;
  });
}

const ALLOCATE = 0x00_03;
const REFUSED = 0x01_13;
const COOKIE = 0x21_12_a4_42;

// A relay asked for with no credential, which TURN refuses by saying its realm.
const asked = (): Buffer => {
  const message = Buffer.alloc(28);
  message.writeUInt16BE(ALLOCATE, 0);
  message.writeUInt16BE(8, 2);
  message.writeUInt32BE(COOKIE, 4);
  randomBytes(12).copy(message, 8);
  // REQUESTED-TRANSPORT: UDP.
  message.writeUInt16BE(0x00_19, 20);
  message.writeUInt16BE(4, 22);
  message.writeUInt8(17, 24);
  return message;
};

export interface TurnReach {
  // For an authority that this host doesn't know, in tests.
  ca?: string;
  domain: string;
  host?: string;
  port?: number;
}

// As a browser would: a certificate that a public authority gave for that name,
// and LiveKit behind it, giving nothing to whoever has no credential.
export async function tryTurn({
  ca,
  domain,
  host = "127.0.0.1",
  port = 443,
}: TurnReach): Promise<void> {
  const socket = connect({
    host,
    port,
    servername: domain,
    ...(ca === undefined ? {} : { ca }),
  });
  const signal = AbortSignal.timeout(5000);
  const question = asked();
  let heard: unknown[];
  try {
    await once(socket, "secureConnect", { signal });
    socket.write(question);
    heard = await once(socket, "data", { signal });
  } finally {
    socket.destroy();
  }
  const answer = heard.at(0);
  if (
    !(answer instanceof Buffer) ||
    answer.length < 20 ||
    answer.readUInt16BE(0) !== REFUSED ||
    // The answer to this question, by its cookie and its id.
    !answer.subarray(4, 20).equals(question.subarray(4, 20))
  ) {
    throw new Error("It didn't refuse a relay to whoever has no credential");
  }
}
