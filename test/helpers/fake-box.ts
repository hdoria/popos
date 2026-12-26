// A box of the runner's that is only an object: what its probe finds when it is
// closed, and files and commands that go nowhere.
import { once } from "node:events";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import { text } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";

import { BoxError } from "../../src/runner/box-error.ts";
import type { AnyBox } from "../../src/runner/boxes.ts";
import type { Ran } from "../../src/runner/protocol.ts";

export const mount = (at: string): Record<string, unknown> => ({
  at,
  bounded: true,
  source: "tmpfs",
  type: "tmpfs",
  writable: true,
});

export const CLOSED = {
  apparmor: "Y",
  capabilities: "0000000000000000",
  ceiling: "00000000000000e0",
  crashes: "core",
  filtered: true,
  interfaces: ["lo"],
  leaves: false,
  limits: { cpu: "100000", memory: "1073741824", processes: "256", swap: "0" },
  mounts: [
    { at: "/", bounded: false, type: "overlay", writable: false },
    mount("/work"),
    mount("/tmp"),
    mount("/link"),
    { ...mount("/dev/shm"), source: "shm" },
    { at: "/etc/hosts", bounded: false, type: "ext4", writable: false },
    { at: "/proc/kcore", bounded: true, type: "tmpfs", writable: true },
  ],
  namespaces: false,
  privileges: false,
  profile: "docker-default (enforce)",
  reads: [],
  signals: false,
  sockets: [],
  user: 10_002,
  writes: [],
};

const said = (stdout: string): Ran => ({
  code: 0,
  cut: false,
  stderr: "",
  stdout,
  timedOut: false,
});

export class FakeBox implements AnyBox {
  readonly kind = "code";
  readonly name: string;
  // Every environment it was opened for, in order.
  readonly opened: string[] = [];
  // Set, the probe finds this too.
  leak: Record<string, unknown> = {};
  // Set, the probe gives no answer in time.
  slow = false;
  // Set, it gives a file whole, however little was asked for.
  careless = false;
  // What it was asked to run, in order, its probe apart.
  readonly ran: string[] = [];
  // What every command writes. Its own words, unless a test says otherwise.
  writes: string | undefined;
  // What its commands leave there, by where each is.
  readonly makes = new Map<string, Uint8Array>();
  env: string | undefined;
  private readonly files = new Map<string, Uint8Array>();
  private readonly ended = new Set<() => void>();

  constructor(name: string) {
    this.name = name;
  }

  // Whether the environment it was last opened for has a network.
  network = false;
  // How many times the link asked for a call of the code's.
  outs = 0;
  // The link's calls that wait for the code to say something.
  private readonly lines: ((call: Socket) => void)[] = [];

  async open(env: string, _lifeMs = 0, network = false): Promise<void> {
    if (this.env !== undefined) {
      throw new BoxError("taken");
    }
    this.env = env;
    this.network = network;
    this.opened.push(env);
    await setTimeout(0);
  }

  // A command that goes on until the box ends is under way.
  get busy(): boolean {
    return this.ended.size > 0;
  }

  // "wait" goes on until the box ends, and "cat" writes one of its files.
  async run(env: string, { command }: { command: string }): Promise<Ran> {
    this.mine(env);
    if (command.includes("probe")) {
      if (this.slow) {
        return { ...said(""), timedOut: true };
      }
      return said(JSON.stringify({ ...CLOSED, ...this.leak }));
    }
    this.ran.push(command);
    if (command.startsWith("cat ")) {
      const file = this.files.get(command.slice(4));
      return file === undefined
        ? { ...said(""), code: 1, stderr: "No such file" }
        : said(Buffer.from(file).toString());
    }
    if (command === "wait") {
      // oxlint-disable-next-line promise/avoid-new -- ended by close
      await new Promise<void>((resolve) => {
        this.ended.add(resolve);
      });
      throw new BoxError("broken");
    }
    return said(this.writes ?? command);
  }

  async put(env: string, to: string, data: Uint8Array): Promise<void> {
    this.mine(env);
    this.files.set(to, data);
    await setTimeout(0);
  }

  async get(
    env: string,
    from: string,
    most = Number.POSITIVE_INFINITY
  ): Promise<Buffer<ArrayBuffer>> {
    this.mine(env);
    await setTimeout(0);
    const file = this.files.get(from) ?? this.makes.get(from);
    if (file === undefined) {
      throw new BoxError("missing");
    }
    if (file.length > most && !this.careless) {
      throw new BoxError("too-big");
    }
    return Buffer.from(file);
  }

  async out(env: string, signal: AbortSignal): Promise<Socket> {
    this.outs += 1;
    this.mine(env);
    // oxlint-disable-next-line promise/avoid-new -- taken by calls
    return await new Promise((resolve, reject) => {
      this.lines.push(resolve);
      signal.addEventListener("abort", () => {
        reject(new BoxError("away"));
      });
    });
  }

  // A call of the code's: what it says reaches the link as from a real box.
  async calls(): Promise<Socket> {
    let line: Socket | undefined;
    const server = createServer(
      { allowHalfOpen: true, pauseOnConnect: true },
      (one) => {
        line = one;
      }
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const at = server.address();
    if (at === null || typeof at === "string") {
      throw new Error("No port");
    }
    const code = connect({ allowHalfOpen: true, port: at.port });
    await once(server, "connection");
    server.close();
    let taken = this.lines.shift();
    while (taken === undefined) {
      // oxlint-disable-next-line no-await-in-loop -- until the link asks again
      await setTimeout(20);
      taken = this.lines.shift();
    }
    if (line === undefined) {
      throw new Error("Nobody called");
    }
    taken(line);
    return code;
  }

  // What its code gets for wanting a line to a place: 200, 403 or 502.
  async wants(place: string): Promise<string> {
    const code = await this.calls();
    code.write(`CONNECT ${place} HTTP/1.1\r\nHost: ${place}\r\n\r\n`);
    const answer = await text(code);
    return answer.split(" ", 2)[1] ?? "";
  }

  async close(env: string): Promise<void> {
    this.mine(env);
    this.env = undefined;
    this.files.clear();
    for (const end of this.ended) {
      end();
    }
    this.ended.clear();
    await setTimeout(0);
  }

  private mine(env: string): void {
    if (this.env !== env) {
      throw new BoxError("not-open");
    }
  }
}
