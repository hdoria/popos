// A command-line AI program run as a child of the server (docs/adr/0012). It
// shares the server's container and user, so everything it may reach is said
// here and enforced by the kernel (Landlock, through setpriv): the system's own
// files, the program, and the two folders of its call. Not the server's key,
// another account's folder, nor what any process was started with. Where the
// kernel can't enforce that, nothing runs.
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";

import { killTree } from "../platform";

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

// `nice` and `choom` put the server first when the container runs short of
// processor or memory.
export function confined(reach: Reach, args: readonly string[]): Command {
  const rules = [
    [`${READ},execute`, "/usr"],
    [READ, "/etc"],
    ["read-file,read-dir,write-file", "/dev"],
    ["read-file,execute", reach.bin],
    ...reach.folders.map((folder) => [WRITE, folder]),
  ];
  return {
    args: [
      ..."-n 10 choom -n 1000 --".split(" "),
      ..."setpriv --no-new-privs --landlock-access fs".split(" "),
      ...rules.flatMap(([may, path]) => [
        "--landlock-rule",
        `path-beneath:${may}:${path}`,
      ]),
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
// refused `secret`, which this process can read. Asked again after a failure.
export function landlock(secret: string): Confine {
  const cat = "/usr/bin/cat";
  let holds: Promise<boolean> | undefined;
  const check = async (): Promise<boolean> => {
    try {
      await readFile(secret);
    } catch {
      return false;
    }
    const reach = { bin: cat, folders: [] };
    const [opens, leaks] = await Promise.all([
      probe(confined(reach, ["/etc/passwd"])),
      probe(confined(reach, [secret])),
    ]);
    return opens && !leaks;
  };
  return async (reach, args) => {
    holds ??= process.platform === "linux" ? check() : Promise.resolve(false);
    if (await holds) {
      return confined(reach, args);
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

async function* nothing(): AsyncGenerator<string> {
  // It never started.
}

// What is still running, ended with the server whatever ends it.
const alive = new Set<number>();
process.once("exit", () => {
  for (const pid of alive) {
    killTree(pid, "SIGKILL");
  }
});

export function start(
  command: Command,
  o: { cwd: string; env: Record<string, string>; memoryMb: number }
): Started {
  const child: ChildProcess = spawn(command.file, command.args, {
    cwd: o.cwd,
    // A group of its own: ending it ends whatever it started.
    detached: true,
    env: o.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const { pid, stderr, stdin, stdout } = child;
  if (pid !== undefined) {
    alive.add(pid);
  }
  let said = "";
  stderr?.setEncoding("utf-8").on("data", (piece: string) => {
    said = (said + piece).slice(-SAID);
  });
  // It may leave before it reads.
  stdin?.on("error", () => {
    // What it was asked fails by its exit.
  });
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
        // Whatever it left behind in its group.
        killTree(pid, "SIGKILL");
        alive.delete(pid);
      }
      resolve(code);
    };
    child.once("exit", gone);
    child.once("error", () => {
      gone(null);
    });
  });
  return {
    end: (text) => {
      stdin?.end(text);
    },
    exited,
    lines: stdout
      ? createInterface({ crlfDelay: Infinity, input: stdout })
      : nothing(),
    said: () => said,
    stop: async () => {
      if (pid !== undefined && alive.has(pid)) {
        killTree(pid);
        kill ??= setTimeout(() => {
          killTree(pid, "SIGKILL");
        }, GRACE_MS);
      }
      await exited;
    },
    write: (text) => {
      stdin?.write(text);
    },
  };
}
