// A box: where an agent's code runs (docs/adr/0015). This program holds it. It
// is root inside a container with no network, no way to write to its own disk
// and three capabilities, and runs everything it is asked as another user, who
// has none. It listens on a socket only the runner's link shares.
//
// It serves one environment and then exits. Docker starts the container again
// with its folders empty, so nothing of one environment is left for the next.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { pipeline } from "node:stream/promises";

import { Output } from "./output.ts";
import {
  boxRequest,
  Counted,
  firstLine,
  lineOf,
  readLine,
} from "./protocol.ts";
import type { BoxRefusal, BoxRequest, Ran } from "./protocol.ts";

const SOCKET = "/link/box.sock";
const WORK = "/work";
// The user the code runs as. The link and this program are other ones.
const CODE = 10_002;
const FILE_MS = 60_000;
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

// Out of memory, the kernel takes the code and not this program, which also
// goes before it for the CPU.
const HELD =
  'echo 1000 >/proc/self/oom_score_adj; ulimit -c 0; cd /work && exec nice -n 10 "$@"';
const PUT = 'mkdir -p -- "$(dirname -- "$1")" && exec cat >"$1"';
// What it is and its size, from the file it already opened, then its bytes.
const GET =
  '[ -f "$1" ] && exec 3<"$1" && stat -L -c "%F|%s" /dev/fd/3 && exec cat <&3';

const contained = (): boolean => {
  try {
    return readFileSync("/proc/1/cmdline", "utf-8").startsWith(
      "/sbin/docker-init"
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
  // oxlint-disable-next-line house/no-direct-shell -- the box is always Linux
  spawn("bash", ["-c", HELD, "bash", "bash", "-c", ...args], {
    // Its own folder is closed to this program: the code goes in by itself.
    cwd: "/",
    detached: true,
    env: ENV,
    gid: CODE,
    stdio: [stdin, "pipe", "pipe"],
    uid: CODE,
  });

// Ends with everything the command left behind, so its streams close too.
const ended = async (child: ChildProcess): Promise<number | null> =>
  // oxlint-disable-next-line promise/avoid-new -- a process has events, not promises
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", endAll);
    child.once("close", (code) => {
      resolve(code);
    });
  });

async function run(
  { command, output, timeoutMs }: Extract<BoxRequest, { op: "run" }>,
  link: Socket
): Promise<Ran> {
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
  let code: number | null = null;
  try {
    code = await ended(child);
  } finally {
    clearTimeout(timer);
    link.off("end", endAll).off("close", endAll);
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

async function put(
  { path: to, size }: Extract<BoxRequest, { op: "put" }>,
  link: Socket
): Promise<BoxRefusal | undefined> {
  const child = started([PUT, "bash", to], "pipe");
  const over = ended(child);
  const timer = setTimeout(endAll, FILE_MS);
  const counted = new Counted(size);
  let whole = false;
  try {
    if (child.stdin !== null) {
      await pipeline(link, counted, child.stdin);
      whole = counted.left === 0;
    }
  } catch {
    endAll();
  }
  const code = await over;
  clearTimeout(timer);
  return code === 0 && whole ? undefined : "missing";
}

// Reads as the code would, so a link it left leads nowhere it can't go.
async function get(
  { most, path: from }: Extract<BoxRequest, { op: "get" }>,
  link: Socket
): Promise<BoxRefusal | undefined> {
  const child = started([GET, "bash", from]);
  const over = ended(child);
  const timer = setTimeout(endAll, FILE_MS);
  let told = false;
  try {
    if (child.stdout === null) {
      return "missing";
    }
    const line = await firstLine(child.stdout);
    const [kind = "", said = ""] = line.split("|");
    const size = Number(said);
    if (!kind.startsWith("regular")) {
      return "missing";
    }
    if (size > most) {
      return "too-big";
    }
    told = true;
    link.write(lineOf({ ok: true, size }));
    await pipeline(child.stdout, new Counted(size), link);
    return undefined;
  } catch {
    if (!told) {
      return "missing";
    }
    // Told a size, the link sees that fewer bytes came.
    link.destroy();
    return undefined;
  } finally {
    clearTimeout(timer);
    endAll();
    await over;
  }
}

// The one environment this box is for, from its first request to its exit.
let environment: string | undefined;
let busy = false;
let leaving = false;

const server = createServer({ allowHalfOpen: true });

// Nothing runs and nobody gets in from here on, even while the exit waits.
const leave = (): void => {
  leaving = true;
  endAll();
  server.close();
  const wait = Math.max(0, SHORTEST_S - process.uptime());
  setTimeout(() => process.exit(0), wait * 1000);
};

async function answer(request: BoxRequest, link: Socket): Promise<void> {
  const refuse = (error: BoxRefusal): void => {
    link.end(lineOf({ error, ok: false }));
  };
  if (request.op === "close") {
    link.end(lineOf({ ok: true }), leave);
    return;
  }
  if (request.op === "open") {
    if (environment !== undefined) {
      refuse("taken");
      return;
    }
    environment = request.env;
    setTimeout(leave, request.lifeMs);
    link.end(lineOf({ ok: true }));
    return;
  }
  if (request.env !== environment) {
    refuse("not-open");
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
      link.end(lineOf({ ok: true, ran }));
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

rmSync(SOCKET, { force: true });
server.on("connection", (link) => {
  void serve(link);
});
server.listen(SOCKET, () => {
  // Its folder gives it the link's group.
  chmodSync(SOCKET, 0o660);
});
process.once("SIGTERM", () => process.exit(0));
