// A real LiveKit, and the voice service in front of it, for the proof of calls
// (postgres-web-calls.test.ts). LiveKit is the program installed on this
// machine, or its image on Linux. The voice service is a private repository, so
// a stand-in here speaks the part of its HTTP contract this server uses, on
// LiveKit's own API. AGENTES_VOICE_DIR=<checkout> runs the real one instead.
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";

import { readBody } from "./fake-voice-service";
import { waitFor } from "./postgres-page";
import { freePort } from "./postgres-proof";

const IMAGE = "livekit/livekit-server:v1.14.1";
const KEY = "proof";
const LOG = 40_000;
// Of a line: some carry a whole offer, and what tells comes first.
const LINE = 700;
// What is asked over and over of every room, and was answered.
const ASKED = /RoomService\.(?:ListRooms|ListParticipants).*"status": "200"/u;
const SPOKEN: SpawnOptions = { stdio: ["ignore", "pipe", "pipe"] };

const installed = (): boolean => {
  try {
    execFileSync("livekit-server", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

export const liveKitReady = process.platform === "linux" || installed();

const part = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

// The code it ended with, or the signal that ended it: one that a signal ends
// has no code.
const end = (child: ChildProcess): number | string | null =>
  child.exitCode ?? child.signalCode;

async function stopped(child: ChildProcess | undefined): Promise<void> {
  if (child && end(child) === null) {
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    await exit;
  }
}

export class LiveKit {
  readonly url: string;
  private readonly secret = randomBytes(24).toString("hex");
  private readonly port: number;
  private readonly config: string;
  private readonly name: string;
  private running: ChildProcess | undefined;
  // The end of what it wrote, for a proof that fails to show.
  log = "";

  private constructor(port: number, tcp: number, udp: number) {
    this.port = port;
    this.name = `calls-proof-livekit-${port}`;
    this.url = `http://127.0.0.1:${port}`;
    this.config = path.join(
      mkdtempSync(path.join(tmpdir(), "calls-livekit-")),
      "livekit.yaml"
    );
    writeFileSync(
      this.config,
      JSON.stringify({
        bind_addresses: ["127.0.0.1"],
        keys: { [KEY]: this.secret },
        logging: { level: "info" },
        port,
        room: { auto_create: false },
        // The browser is told to reach it at 127.0.0.1, where it doesn't listen by
        // itself: a call would work only once LiveKit reached the browser. What
        // the browser offers is settled in call-media.ts.
        rtc: {
          enable_loopback_candidate: true,
          ips: { includes: ["127.0.0.1/32"] },
          node_ip: "127.0.0.1",
          tcp_port: tcp,
          udp_port: udp,
          use_external_ip: false,
        },
      })
    );
  }

  static async start(): Promise<LiveKit> {
    const one = new LiveKit(
      await freePort(),
      await freePort(),
      await freePort()
    );
    const child = installed()
      ? spawn("livekit-server", ["--config", one.config], SPOKEN)
      : spawn(
          "docker",
          [
            "run",
            "--rm",
            "--network=host",
            `--name=${one.name}`,
            `--volume=${one.config}:/livekit.yaml:ro`,
            IMAGE,
            "--config=/livekit.yaml",
          ],
          SPOKEN
        );
    one.running = child;
    // Ended, and all it wrote is read.
    const gone = new Promise<void>((resolve) => {
      child.once("close", () => {
        resolve();
      });
    });
    for (const out of [child.stdout, child.stderr]) {
      if (out) {
        createInterface({ input: out }).on("line", (line) => {
          one.wrote(line);
        });
      }
    }
    try {
      await waitFor(
        "LiveKit's start",
        async () => {
          const how = end(child);
          if (how !== null) {
            throw new Error(`It ended by itself (${how})`);
          }
          try {
            const res = await fetch(one.url, {
              signal: AbortSignal.timeout(5000),
            });
            return res.ok;
          } catch {
            return false;
          }
        },
        120_000
      );
    } catch (error) {
      // Nobody else would stop it, and its last words can come after its end.
      child.kill("SIGTERM");
      await Promise.race([gone, wait(5000, undefined, { ref: false })]);
      throw new Error(`LiveKit didn't start. ${String(error)}\n${one.log}`, {
        cause: error,
      });
    }
    return one;
  }

  private wrote(line: string): void {
    if (!ASKED.test(line)) {
      this.log = `${this.log}${line.slice(0, LINE)}\n`.slice(-LOG);
    }
  }

  // Told once, it waits for everyone in a call to leave: twice, it goes.
  async stop(): Promise<void> {
    const gone = stopped(this.running);
    const again = setInterval(() => {
      this.running?.kill("SIGTERM");
    }, 1000);
    try {
      await gone;
    } finally {
      clearInterval(again);
    }
  }

  // Alive and answering nobody, as when the way to it is cut: it closes nothing.
  freeze(still: boolean): void {
    if (installed()) {
      this.running?.kill(still ? "SIGSTOP" : "SIGCONT");
    } else {
      execFileSync("docker", [still ? "pause" : "unpause", this.name], {
        stdio: "ignore",
        timeout: 20_000,
      });
    }
  }

  // What the voice service needs to reach it.
  get env(): Record<string, string> {
    return {
      LIVEKIT_API_KEY: KEY,
      LIVEKIT_API_SECRET: this.secret,
      LIVEKIT_URL: `ws://127.0.0.1:${this.port}`,
    };
  }

  token(video: object, who: object = {}, seconds = 60): string {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      exp: now + seconds,
      iss: KEY,
      nbf: now - 5,
      video,
      ...who,
    };
    const said = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
    const sign = createHmac("sha256", this.secret).update(said);
    return `${said}.${sign.digest("base64url")}`;
  }

  // Undefined: LiveKit has no such thing.
  async ask(
    method: string,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown> | undefined> {
    const room = body.room ?? body.name;
    const token = this.token({
      room,
      roomAdmin: true,
      roomCreate: true,
      roomList: true,
    });
    const res = await fetch(`${this.url}/twirp/livekit.RoomService/${method}`, {
      body: JSON.stringify(body),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    if (res.status === 404) {
      return undefined;
    }
    if (!res.ok) {
      throw new Error(`LiveKit answered ${res.status} to ${method}`);
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- LiveKit's own answer, read by the tests alone
    return (await res.json()) as Record<string, unknown>;
  }

  // Undefined: there is no room.
  async people(room: string): Promise<string[] | undefined> {
    const rooms = await this.ask("ListRooms", { names: [room] });
    if (!Array.isArray(rooms?.rooms) || rooms.rooms.length === 0) {
      return undefined;
    }
    const found = await this.ask("ListParticipants", { room });
    const people = Array.isArray(found?.participants) ? found.participants : [];
    return people.map((p: { identity: string }) => p.identity).toSorted();
  }
}

export interface Voice {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  token: string;
  url: string;
}

async function standIn(
  livekit: LiveKit,
  req: IncomingMessage,
  token: string
): Promise<[number, object?]> {
  if (req.headers.authorization !== `Bearer ${token}`) {
    return [401];
  }
  const body = await readBody(req);
  const [room = String(body.callId), what, identity = ""] = decodeURIComponent(
    req.url ?? ""
  )
    .split("/")
    .slice(3);
  if (req.method === "POST" && what === undefined) {
    await livekit.ask("CreateRoom", { emptyTimeout: 300, name: room });
    return [204];
  }
  const people = await livekit.people(room);
  if (!people) {
    return [404, { code: "call_not_found" }];
  }
  if (what === "tokens") {
    const grant = {
      canPublish: true,
      canPublishSources: ["microphone", "camera"],
      canSubscribe: true,
      room,
      roomJoin: true,
    };
    const who = { name: body.name, sub: body.identity };
    return [200, { token: livekit.token(grant, who, Number(body.ttlSeconds)) }];
  }
  if (req.method === "GET") {
    return [200, { identities: people }];
  }
  const gone = await (what === "people"
    ? livekit.ask("RemoveParticipant", { identity, room })
    : livekit.ask("DeleteRoom", { room }));
  return gone ? [204] : [404, { code: "not_in_call" }];
}

const spoken = (livekit: LiveKit, token: string): Server =>
  createServer((req, res) => {
    void (async () => {
      let answer: [number, object?] = [500];
      try {
        answer = await standIn(livekit, req, token);
      } catch {
        // LiveKit failed: a 500, as the service answers.
      }
      const [status, body] = answer;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body && JSON.stringify(body));
    })();
  });

export async function voiceOn(livekit: LiveKit): Promise<Voice> {
  const port = await freePort();
  const token = randomBytes(24).toString("hex");
  const url = `http://127.0.0.1:${port}`;
  const real = process.env.AGENTES_VOICE_DIR;
  let server: Server | undefined;
  let program: ChildProcess | undefined;
  return {
    start: async () => {
      if (real === undefined) {
        server = spoken(livekit, token).listen(port, "127.0.0.1");
        await once(server, "listening");
        return;
      }
      const run = `import uvicorn; from agentes_voice.api import create_app; uvicorn.run(create_app(), host='127.0.0.1', port=${port}, log_level='error')`;
      program = spawn(path.join(real, ".venv/bin/python"), ["-c", run], {
        cwd: real,
        env: {
          ...livekit.env,
          DATA_DIR: mkdtempSync(path.join(tmpdir(), "calls-voice-")),
          PATH: process.env.PATH,
          SERVICE_TOKEN: token,
        },
        stdio: "inherit",
      });
      await waitFor(
        "the voice service's start",
        async () => {
          try {
            const res = await fetch(`${url}/v1/health`);
            return res.ok;
          } catch {
            return false;
          }
        },
        60_000
      );
    },
    stop: async () => {
      server?.closeAllConnections();
      server?.close();
      server = undefined;
      await stopped(program);
    },
    token,
    url,
  };
}
