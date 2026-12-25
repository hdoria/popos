// A command-line AI program run as a child of the server (docs/adr/0012). It
// shares the server's container and user, so everything it may reach is said
// here and enforced by the kernel (Landlock, through setpriv): the system's own
// files, the program, and the two folders of its call. Not the server's key,
// another account's folder, nor what any process was started with. A filter of
// its calls (call-filter.ts) keeps it from starting another program, from
// ending the server or another account's, and from closing the server's files.
// Where the kernel can't enforce that, nothing runs.
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import path from "node:path";
import type { Readable } from "node:stream";
import {
  setImmediate as polled,
  setTimeout as delay,
} from "node:timers/promises";

import { killTree } from "../platform";
import { callFilter } from "./call-filter";

export interface Reach {
  // The program itself.
  bin: string;
  // Folders it reads and writes.
  folders: readonly string[];
}

export interface Command {
  file: string;
  args: string[];
}

// Null: this machine can't hold a program to its reach.
export type Confine = (
  reach: Reach,
  args: readonly string[]
) => Promise<Command | null>;

const READ = "read-file,read-dir";
const WRITE = `${READ},write-file,truncate,refer,make-reg,make-dir,make-sym,make-sock,remove-file,remove-dir`;

// The filter names the process it holds, which only that process knows: it
// writes its own, opens it and takes it away, and then becomes `setpriv` and the
// program. Every step before the program is ours.
const FILTERED = String.raw`umask 077
bytes() { printf '\\0%o' $(($1 & 255)) $(($1 >> 8 & 255)) $(($1 >> 16 & 255)) $(($1 >> 24 & 255)); }
own=$1.$$ calls=$2
shift 2
printf "$calls" "$(bytes $$)" "$(bytes -$$)" >"$own" && exec 3<"$own" && rm "$own" && exec "$@"`;

interface Filter {
  // Where each is written, with its process's number added.
  at: string;
  calls: string;
}

// `nice` and `choom` put the server first when the container runs short of
// processor or memory.
function confined(
  reach: Reach,
  args: readonly string[],
  filter: Filter
): Command {
  const rules = [
    [`${READ},execute`, "/usr"],
    [READ, "/etc"],
    ["read-file,read-dir,write-file", "/dev"],
    ["read-file,execute", reach.bin],
    ...reach.folders.map((folder) => [WRITE, folder]),
  ];
  return {
    args: [
      ..."-n 10 choom -n 1000 -- sh -c".split(" "),
      FILTERED,
      "sh",
      filter.at,
      filter.calls,
      ..."setpriv --no-new-privs --landlock-access fs".split(" "),
      ...rules.flatMap(([may, at]) => [
        "--landlock-rule",
        `path-beneath:${may}:${at}`,
      ]),
      "--seccomp-filter",
      "/dev/fd/3",
      "--",
      reach.bin,
      ...args,
    ],
    file: "nice",
  };
}

export const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin";

const PROBE_MS = 5000;
const probe = async (command: Command): Promise<boolean> =>
  // oxlint-disable-next-line promise/avoid-new -- a process says it ended with an event
  await new Promise((resolve) => {
    const o = { env: { PATH: SYSTEM_PATH }, timeout: PROBE_MS };
    execFile(command.file, command.args, o, (error) => {
      resolve(error === null);
    });
  });

// Holds only once seen: a confined `cat` opens a file of the system and is
// refused `secret`, which this process can read; a confined `chmod` closes
// nothing; and a confined shell can't signal this process nor start another.
// Asked again after a failure. The filters are written beside `secret`.
export function landlock(secret: string): Confine {
  const at = path.join(path.dirname(secret), "program-calls");
  const calls = callFilter();
  let holds: Promise<boolean> | undefined;
  const check = async (filter: Filter): Promise<boolean> => {
    const run = async (bin: string, ...args: string[]): Promise<boolean> =>
      await probe(confined({ bin, folders: [] }, args, filter));
    const open = `${at}.open`;
    try {
      await readFile(secret);
      await writeFile(open, "", { mode: 0o600 });
    } catch {
      return false;
    }
    const seen = await Promise.all([
      run("/usr/bin/cat", "/etc/passwd"),
      run("/usr/bin/cat", secret),
      run("/usr/bin/chmod", "000", open),
      run("/usr/bin/sh", "-c", "kill -0 $$"),
      run("/usr/bin/sh", "-c", `kill -0 ${process.pid}`),
      run("/usr/bin/sh", "-c", "(:)"),
    ]);
    const { mode } = await stat(open);
    return (
      seen.join(",") === "true,false,true,true,false,false" &&
      mode % 0o1000 === 0o600
    );
  };
  return async (reach, args) => {
    if (process.platform !== "linux" || calls === undefined) {
      return null;
    }
    const filter = { at, calls };
    holds ??= check(filter);
    if (await holds) {
      return confined(reach, args, filter);
    }
    holds = undefined;
    return null;
  };
}

export interface Started {
  lines: AsyncIterable<string>;
  // Everything it said on its error output, cut to its end.
  said: () => string;
  write: (text: string) => void;
  end: (text?: string) => void;
  // Ends it and everything it started. Resolves once it is gone.
  stop: () => Promise<void>;
  exited: Promise<number | null>;
}

const GRACE_MS = 2000;
const LAST_MS = 250;
const CLOSE_MS = 2000;
const MEMORY_MS = 1000;
const SAID = 8000;

// Its own memory, without the pages of the program's file, in megabytes.
async function memoryOf(pid: number): Promise<number> {
  try {
    const status = await readFile(`/proc/${pid}/status`, "utf-8");
    return (
      Number(/(?<=^RssAnon:\s+)\d+(?= kB$)/mu.exec(status)?.[0] ?? 0) / 1024
    );
  } catch {
    return 0;
  }
}

async function endOver(pid: number | undefined, mb: number): Promise<void> {
  if (pid !== undefined && (await memoryOf(pid)) > mb) {
    killTree(pid, "SIGKILL");
  }
}

// What every process of one run is started with, so that one which left its
// group is still known.
const RUN = "POPOS_RUN";

interface Running {
  pid: number;
  parent: number;
  group: number;
  ours: boolean;
}

// Nothing for one that keeps it to itself: whose child it is tells it still.
function environmentOf(pid: string): string[] {
  try {
    return readFileSync(`/proc/${pid}/environ`, "utf-8").split("\0");
  } catch {
    return [];
  }
}

function running(run: string): Running[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/u.test(name))
    .flatMap((name) => {
      try {
        // After the program's name, which may hold anything.
        const [, parent, group] = readFileSync(`/proc/${name}/stat`, "utf-8")
          .replace(/^.*\) /su, "")
          .split(" ");
        return [
          {
            group: Number(group),
            ours: environmentOf(name).includes(`${RUN}=${run}`),
            parent: Number(parent),
            pid: Number(name),
          },
        ];
      } catch {
        // Gone meanwhile.
        return [];
      }
    });
}

// Ends what the program started and moved to a group of its own. While the
// program is there this finds even one started with another environment.
function endStrays(pid: number, run: string): void {
  if (process.platform !== "linux") {
    return;
  }
  const all = running(run);
  const kin = new Set([pid]);
  // A set goes on to what is added to it meanwhile.
  for (const p of all.filter((q) => q.ours)) {
    kin.add(p.pid);
  }
  for (const parent of kin) {
    for (const p of all.filter((q) => q.parent === parent)) {
      kin.add(p.pid);
    }
  }
  for (const p of all.filter((q) => kin.has(q.pid) && q.group !== pid)) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
      // Gone meanwhile.
    }
  }
}

// Far above the longest answer asked for, as for a provider's own.
const MAX_OUTPUT = 4 * 1024 * 1024;

// Its output, a line at a time, until it ends or is closed. `over` when it
// says more than any answer and twice `told`, the bytes it was given, which
// Codex repeats: it is not read further.
async function* linesOf(
  output: Readable,
  told: () => number,
  over: () => void
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let size = 0;
  // Joined once their line ends: one with a picture comes in many pieces.
  let rest: string[] = [];
  try {
    // Left open when the reading ends first, so the program can finish.
    const pieces: AsyncIterable<Buffer> = output.iterator({
      destroyOnReturn: false,
    });
    for await (const piece of pieces) {
      size += piece.length;
      if (size > MAX_OUTPUT + 2 * told()) {
        over();
        return;
      }
      const [first = "", ...lines] = decoder
        .decode(piece, { stream: true })
        .split("\n");
      rest.push(first);
      for (const line of lines) {
        yield rest.join("").replace(/\r$/u, "");
        rest = [line];
      }
    }
  } catch {
    // Closed with the program: there is no more of it.
  }
  const last = rest.join("");
  if (last !== "") {
    yield last;
  }
}

async function* nothing(): AsyncGenerator<string> {
  // It never started.
}

// What is still running, ended with the server whatever ends it.
const alive = new Map<number, string>();
function endAll(pid: number, run: string): void {
  endStrays(pid, run);
  killTree(pid, "SIGKILL");
}
process.once("exit", () => {
  for (const [pid, run] of alive) {
    endAll(pid, run);
  }
});

export function start(
  command: Command,
  o: { cwd: string; env: Record<string, string>; memoryMb: number }
): Started {
  const run = randomUUID();
  const child: ChildProcess = spawn(command.file, command.args, {
    cwd: o.cwd,
    // A group of its own: ending it ends whatever it started.
    detached: true,
    env: { ...o.env, [RUN]: run },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const { pid, stderr, stdin, stdout } = child;
  if (pid !== undefined) {
    alive.set(pid, run);
  }
  let said = "";
  stderr?.setEncoding("utf-8").on("data", (piece: string) => {
    said = (said + piece).slice(-SAID);
  });
  // It may leave before it reads.
  stdin?.on("error", () => {
    // What it was asked fails by its exit.
  });
  // Its last words are read as long as they come, up to a limit. Whatever else
  // holds its output open, or goes on writing to it, keeps nobody waiting.
  const close = async (until: number, read = -1): Promise<void> => {
    const now = stdout instanceof Socket ? stdout.bytesRead : read;
    if (now !== read && Date.now() < until) {
      await delay(LAST_MS, undefined, { ref: false });
      // After what had arrived by then was read.
      await polled();
      await close(until, now);
      return;
    }
    stdout?.destroy();
    stderr?.destroy();
  };
  let kill: NodeJS.Timeout | undefined;
  const watch = setInterval(() => {
    void endOver(pid, o.memoryMb);
  }, MEMORY_MS);
  // oxlint-disable-next-line promise/avoid-new -- a process says it ended with an event
  const exited = new Promise<number | null>((resolve) => {
    const gone = (code: number | null): void => {
      clearInterval(watch);
      clearTimeout(kill);
      if (pid !== undefined) {
        // Whatever it left behind.
        endAll(pid, run);
        alive.delete(pid);
      }
      void close(Date.now() + CLOSE_MS);
      resolve(code);
    };
    child.once("exit", gone);
    child.once("error", () => {
      gone(null);
    });
  });
  const stop = async (): Promise<void> => {
    if (pid !== undefined && alive.has(pid)) {
      endStrays(pid, run);
      killTree(pid);
      kill ??= setTimeout(() => {
        killTree(pid, "SIGKILL");
      }, GRACE_MS);
    }
    await exited;
  };
  let told = 0;
  const tell = (text: string): string => {
    told += Buffer.byteLength(text);
    return text;
  };
  return {
    end: (text = "") => {
      stdin?.end(tell(text));
    },
    exited,
    lines: stdout
      ? linesOf(
          stdout,
          () => told,
          () => {
            void stop();
          }
        )
      : nothing(),
    said: () => said,
    stop,
    write: (text) => {
      stdin?.write(tell(text));
    },
  };
}
