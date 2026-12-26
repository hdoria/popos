// A box: where an agent's code runs (docs/adr/0016). This program holds it. It
// is root inside a container with no network, no way to write to its own disk
// and three capabilities, and runs everything it is asked as another user, who
// has none. It listens on a socket only the runner's link shares.
//
// It serves one environment and then exits. Docker starts the container again
// with its folders empty, so nothing of one environment is left for the next.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { Output } from "./output.ts";
import {
  boxRequest,
  Counted,
  firstLine,
  lineOf,
  readLine,
  WAY_OUT,
} from "./protocol.ts";
import type { BoxRefusal, BoxRequest, Ran } from "./protocol.ts";

const DOOR = "/link";
const SOCKET = `${DOOR}/box.sock`;
const WORK = "/work";
// The user the code runs as. The link and this program are other ones.
const CODE = 10_002;
const FILE_MS = 60_000;
// To put in its place a file that has all come.
const SETTLE_MS = 10_000;
// Docker waits twice as long before each start, up to a minute, of a container
// that keeps ending sooner than ten seconds after it started.
const SHORTEST_S = 10;

// Everything the code's processes get from here.
const ENV = {
  HOME: WORK,
  LANG: "C.UTF-8",
  PATH: "/usr/local/bin:/usr/bin:/bin",
  TMPDIR: "/tmp",
};

const PROXY = `http://${WAY_OUT.host}:${WAY_OUT.port}`;
// Also for what runs with a network. Each program has its own word for it.
const NETWORK_ENV = {
  HTTPS_PROXY: PROXY,
  HTTP_PROXY: PROXY,
  NODE_USE_ENV_PROXY: "1",
  NO_PROXY: "localhost,127.0.0.1",
  // What it installs goes to its own folder: the system's is only to read.
  PIP_BREAK_SYSTEM_PACKAGES: "1",
  PIP_USER: "1",
  http_proxy: PROXY,
  https_proxy: PROXY,
  no_proxy: "localhost,127.0.0.1",
};
// Of the code's calls, how many wait for the link to take them.
const CALLS = 64;

// Out of memory, the kernel takes the code before this program, which also goes
// before it for the CPU. Code that sets out to can still have the box ended.
const HELD =
  'echo 1000 >/proc/self/oom_score_adj; ulimit -c 0; cd /work && exec nice -n 10 "$@"';
// 3: there is nowhere to put it.
const NOWHERE = 3;
// In its place only once it is whole, so a file that did not fit, or did not
// all come, leaves what was there before. What a link names is what changes, and
// a program stays one.
const PUT = `
f=$(realpath -m -- "$1") && d=$(dirname -- "$f")
mkdir -p -- "$d" && { [ ! -e "$f" ] || [ -f "$f" ]; } && t=$(mktemp -- "$d/.put.XXXXXX") || exit ${NOWHERE}
cat >"$t" && [ "$(stat -c %s -- "$t")" = "$2" ] && chmod 644 -- "$t" && { [ ! -e "$f" ] || chmod --reference="$f" -- "$t"; } && mv -fT -- "$t" "$f" && exit 0
rm -f -- "$t"
exit 4`;
// What it is and its size, from the file it already opened, then its bytes.
const GET =
  '[ -f "$1" ] && exec 3<"$1" && stat -L -c "%F|%s" /dev/fd/3 && exec cat <&3';

// Whether this environment has a network, from its first request.
let networked = false;

const contained = (): boolean => {
  try {
    return (
      process.ppid === 1 &&
      readFileSync("/proc/1/cmdline", "utf-8").startsWith("/sbin/docker-init")
    );
  } catch {
    return false;
  }
};

// -1 is every process there is but this one and the container's first: only a
// container may run this.
if (!contained()) {
  throw new Error("A box only runs in its own container");
}

const endAll = (): void => {
  try {
    process.kill(-1, "SIGKILL");
  } catch {
    // None left.
  }
};

const started = (
  args: readonly string[],
  stdin: "ignore" | "pipe" = "ignore"
): ChildProcess =>
  // --norc: with a socket to read from, bash would first run what the code left
  // in its own .bashrc.
  // oxlint-disable-next-line house/no-direct-shell -- the box is always Linux
  spawn(
    "bash",
    ["--norc", "-c", HELD, "bash", "bash", "--norc", "-c", ...args],
    {
      // Its own folder is closed to this program: the code goes in by itself.
      cwd: "/",
      detached: true,
      env: networked ? { ...ENV, ...NETWORK_ENV } : ENV,
      gid: CODE,
      stdio: [stdin, "pipe", "pipe"],
      uid: CODE,
    }
  );

// Ends with everything the command left behind, so its streams close too.
// Undefined when it never started. It doesn't reject: what waits for it may be
// waiting for something else first, and this program must outlive that.
const ended = async (child: ChildProcess): Promise<number | null | undefined> =>
  // oxlint-disable-next-line promise/avoid-new -- a process has events, not promises
  await new Promise((resolve) => {
    child.once("error", () => {
      resolve(undefined);
    });
    child.once("exit", endAll);
    child.once("close", (code) => {
      resolve(code);
    });
  });

async function run(
  { command, output, timeoutMs }: Extract<BoxRequest, { op: "run" }>,
  link: Socket
): Promise<Ran | undefined> {
  const child = started([command]);
  const [stdout, stderr] = [new Output(output), new Output(output)];
  child.stdout?.on("data", (d: Buffer) => {
    stdout.add(d);
  });
  child.stderr?.on("data", (d: Buffer) => {
    stderr.add(d);
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    endAll();
  }, timeoutMs);
  // The link hung up: nobody waits for this any more.
  link.once("end", endAll).once("close", endAll);
  // Read, so that the end is seen.
  link.resume();
  const code = await ended(child);
  clearTimeout(timer);
  link.off("end", endAll).off("close", endAll);
  if (code === undefined) {
    return undefined;
  }
  return {
    code,
    stderr: stderr.text(),
    stdout: stdout.text(),
    timedOut,
    // After the texts, which take in what the decoders still held.
    cut: stdout.cut || stderr.cut,
  };
}

const closed = async (link: Socket): Promise<void> => {
  // oxlint-disable-next-line promise/avoid-new -- a socket has events, not promises
  await new Promise<void>((resolve) => {
    link.once("close", () => {
      resolve();
    });
  });
};

// Room for more, or nobody left to take it or to send it.
async function drained(
  stdin: Writable,
  ends: readonly Promise<unknown>[]
): Promise<void> {
  try {
    await Promise.race([once(stdin, "drain"), ...ends]);
  } catch {
    // It closed.
  }
}

// Takes in the whole file even when there is nowhere to put it: whoever sends
// it hears why only after its last byte.
async function put(
  { path: to, size }: Extract<BoxRequest, { op: "put" }>,
  link: Socket
): Promise<BoxRefusal | undefined> {
  const child = started([PUT, "bash", to, String(size)], "pipe");
  const over = ended(child);
  const gone = closed(link);
  // PUT is not killed for a late sender: it takes away what it had so far.
  const late = setTimeout(() => {
    link.destroy();
  }, FILE_MS);
  const { stdin } = child;
  // Its exit says what happened.
  stdin?.on("error", () => {
    // Nothing more goes in.
  });
  let left = size;
  try {
    for await (const chunk of link.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk)) {
        break;
      }
      left -= chunk.length;
      if (left < 0) {
        break;
      }
      if (stdin?.writable === true && !stdin.write(chunk)) {
        await drained(stdin, [over, gone]);
      }
    }
  } catch {
    // Whoever sent it is gone. The file that didn't all come is not kept.
  }
  clearTimeout(late);
  stdin?.end();
  const stuck = setTimeout(endAll, SETTLE_MS);
  const code = await over;
  clearTimeout(stuck);
  if (left !== 0) {
    return "invalid";
  }
  if (code === 0) {
    return undefined;
  }
  if (code === undefined) {
    return "crowded";
  }
  return code === NOWHERE ? "missing" : "no-room";
}

// Sends what GET says. Undefined once it told a size, even if not all came.
async function send(
  stdout: Readable,
  most: number,
  link: Socket
): Promise<BoxRefusal | undefined> {
  let size = 0;
  try {
    const line = await firstLine(stdout);
    const [kind = "", said = ""] = line.split("|");
    size = Number(said);
    if (!kind.startsWith("regular")) {
      return "missing";
    }
  } catch {
    return "missing";
  }
  if (size > most) {
    return "too-big";
  }
  try {
    link.write(lineOf({ ok: true, size }));
    // Its end is said once the box is free again.
    await pipeline(stdout, new Counted(size), link, { end: false });
  } catch {
    // The link sees that fewer bytes came.
    link.destroy();
  }
  return undefined;
}

// Reads as the code would, so a link it left leads nowhere it can't go.
async function get(
  { most, path: from }: Extract<BoxRequest, { op: "get" }>,
  link: Socket
): Promise<BoxRefusal | undefined> {
  const child = started([GET, "bash", from]);
  const over = ended(child);
  const timer = setTimeout(() => {
    endAll();
    link.destroy();
  }, FILE_MS);
  const wrong =
    child.stdout === null ? "missing" : await send(child.stdout, most, link);
  clearTimeout(timer);
  endAll();
  const code = await over;
  if (wrong === undefined) {
    link.end();
    return undefined;
  }
  return code === undefined ? "crowded" : wrong;
}

// ---------- the way out ----------

// The box has no network. What the code sends to WAY_OUT goes, byte for byte,
// to a call the link left waiting here, and the link decides where it leads
// (way-out.ts). This program reads none of it.
const lines = new Set<Socket>();
const calls = new Set<Socket>();

const drop = (one: Socket): void => {
  one.destroy();
};

async function joined(call: Socket, line: Socket): Promise<void> {
  line.write(lineOf({ ok: true }));
  try {
    await Promise.all([pipeline(call, line), pipeline(line, call)]);
  } catch {
    drop(call);
    drop(line);
  }
}

const first = (some: Set<Socket>): Socket | undefined => {
  const [one] = some;
  if (one !== undefined) {
    some.delete(one);
  }
  return one;
};

function match(): void {
  while (lines.size > 0 && calls.size > 0) {
    const [line, call] = [first(lines), first(calls)];
    if (line !== undefined && call !== undefined) {
      void joined(call, line);
    }
  }
}

function waits(one: Socket, among: Set<Socket>): void {
  among.add(one);
  one.once("close", () => {
    among.delete(one);
  });
  match();
}

const wayOut = createServer({ allowHalfOpen: true, pauseOnConnect: true });
wayOut.on("connection", (call) => {
  call.on("error", () => {
    drop(call);
  });
  if (calls.size >= CALLS) {
    drop(call);
    return;
  }
  waits(call, calls);
});

const openWayOut = async (): Promise<void> => {
  wayOut.listen(WAY_OUT.port, WAY_OUT.host);
  await once(wayOut, "listening");
};

// The one environment this box is for, from its first request to its exit.
let environment: string | undefined;
let busy = false;
let leaving = false;

const server = createServer({ allowHalfOpen: true });

// Nothing runs and nobody gets in from here on, even while the exit waits.
const leave = (): void => {
  if (leaving) {
    return;
  }
  leaving = true;
  endAll();
  server.close();
  const wait = Math.max(0, SHORTEST_S - process.uptime());
  setTimeout(() => process.exit(0), wait * 1000);
};

async function answer(request: BoxRequest, link: Socket): Promise<void> {
  const refuse = (error: BoxRefusal): void => {
    // What it still sends is thrown away, or its end would never be seen.
    link.resume().end(lineOf({ error, ok: false }));
  };
  if (request.op === "open") {
    if (environment !== undefined) {
      refuse("taken");
      return;
    }
    environment = request.env;
    setTimeout(leave, request.lifeMs);
    if (request.network === true) {
      networked = true;
      await openWayOut();
    }
    // The environment is whose this connection is. When it ends, by a link that
    // stopped or that gave up waiting, nobody is left to use or to close it.
    link.once("end", leave).once("close", leave);
    if (link.destroyed || link.readableEnded) {
      leave();
      return;
    }
    link.resume().write(lineOf({ ok: true }));
    return;
  }
  if (request.env !== environment) {
    refuse("not-open");
    return;
  }
  if (request.op === "close") {
    link.end(lineOf({ ok: true }));
    leave();
    return;
  }
  if (request.op === "out") {
    if (networked) {
      // Read, so that its end is seen. It says nothing before it is answered.
      link.once("end", () => {
        drop(link);
      });
      waits(link.resume(), lines);
    } else {
      refuse("not-open");
    }
    return;
  }
  if (busy) {
    refuse("busy");
    return;
  }
  busy = true;
  try {
    if (request.op === "run") {
      const ran = await run(request, link);
      if (ran === undefined) {
        refuse("crowded");
      } else {
        link.end(lineOf({ ok: true, ran }));
      }
      return;
    }
    const wrong = await (request.op === "put"
      ? put(request, link)
      : get(request, link));
    if (wrong !== undefined) {
      refuse(wrong);
    } else if (request.op === "put") {
      link.end(lineOf({ ok: true }));
    }
  } finally {
    busy = false;
  }
}

async function serve(link: Socket): Promise<void> {
  // One that hangs up in the middle is not this program's end.
  link.on("error", () => {
    link.destroy();
  });
  try {
    const request = boxRequest(await readLine(link));
    if (leaving) {
      link.destroy();
      return;
    }
    if (request === undefined) {
      link.end(lineOf({ error: "invalid", ok: false }));
      return;
    }
    await answer(request, link);
  } catch {
    link.destroy();
  }
}

// The folder outlives the box while the link holds it.
for (const name of readdirSync(DOOR)) {
  rmSync(`${DOOR}/${name}`, { force: true, recursive: true });
}
server.on("connection", (link) => {
  void serve(link);
});
server.listen(SOCKET, () => {
  // Its folder gives it the link's group.
  chmodSync(SOCKET, 0o660);
});
process.once("SIGTERM", () => process.exit(0));
