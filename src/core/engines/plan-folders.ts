// Where each subscription's program keeps its sign-in (docs/adr/0012). An
// account has a folder of its own and, in it, one for each sign-in: the one in
// force is named by when it was recorded, and one being made has a folder
// apart, which takes its place only once it is recorded. Whatever is given up
// never touches what the account had. Nothing here opens a program's files.
import { lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { isRecord } from "../ai/service";

// Ours, and a single name: it becomes a folder's.
const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,63}$/u;
// Of an account nobody ever signed in to: its program says so itself.
const NONE = "0";

// Of an account whose one sign-in is being moved. No account's name has a dot.
const MOVING = ".moving";
// Of an account that is past the first version, with something left of it.
const PAST = ".past";

const EMPTY = "{}".length;

const drop = async (folder: string): Promise<void> => {
  await rm(folder, { force: true, recursive: true });
};

// Only the code: a message has the path, and so the account.
const told = (error: unknown): void => {
  // oxlint-disable-next-line no-console -- the server's log is its output
  console.error(
    "[ai-accounts] a sign-in's folder could not be read or deleted:",
    isRecord(error) && typeof error.code === "string" ? error.code : "unknown"
  );
};

// What can't go stays for a start that can delete it.
const dropped = async (folder: string): Promise<void> => {
  try {
    await drop(folder);
  } catch (error) {
    told(error);
  }
};

// What is there itself, never what it is a way to.
async function kindOf(at: string): Promise<"file" | "folder" | undefined> {
  try {
    const found = await lstat(at);
    if (found.isFile()) {
      return "file";
    }
    return found.isDirectory() ? "folder" : undefined;
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

// Whether a program's sign-in is there: a file of its own with something in it.
// Grok writes an empty record over one that is over.
export async function hasSignIn(at: string): Promise<boolean> {
  if ((await kindOf(at)) !== "file") {
    return false;
  }
  const { size } = await lstat(at);
  return size > EMPTY;
}

// Leaves there only the files it names: whatever else a program wrote, or was
// made to write, may set how it runs the next time.
export async function onlyThese(
  folder: string,
  names: readonly string[]
): Promise<void> {
  const left = await readdir(folder, { withFileTypes: true });
  await Promise.all(
    left
      .filter((f) => !(f.isFile() && names.includes(f.name)))
      .map(async (f) => {
        await drop(path.join(folder, f.name));
      })
  );
}

export interface Recorded {
  // The file its program keeps a sign-in in, by its name alone.
  credential: string;
  id: string;
  signedInAt: number | null;
}

export interface Placed {
  folder: string;
  // What was in force before, if anything.
  old?: string;
  // Puts that in force again.
  undo: () => void;
}

export class PlanFolders {
  private readonly dir: string;
  // The sign-in in force of each account, by its folder's name.
  private readonly inForce = new Map<string, string>();
  // How many use each folder now, and those that go when nobody does.
  private readonly uses = new Map<string, number>();
  private readonly leaving = new Set<string>();

  constructor(dir: string) {
    this.dir = dir;
  }

  // At the server's start: all but the sign-ins in force goes. A server that
  // stopped half way may have left one that nothing recorded. What can't go stays
  // for a later start, and is never in force. Tells the accounts whose recorded
  // sign-in is not there, as after a database restored without these folders, or
  // can't be read.
  async open(accounts: readonly Recorded[]): Promise<string[]> {
    await mkdir(this.dir, { mode: 0o700, recursive: true });
    // What could not be moved may be the account's only sign-in: it stays whole.
    const unmoved = new Set<string>();
    await Promise.all(
      accounts.map(async (account) => {
        try {
          await this.moved(account);
        } catch (error) {
          told(error);
          unmoved.add(account.id).add(`${account.id}${MOVING}`);
          return;
        }
        try {
          await this.past(account);
        } catch (error) {
          told(error);
        }
      })
    );
    for (const { id, signedInAt } of accounts) {
      if (signedInAt !== null) {
        this.inForce.set(id, String(signedInAt));
      }
    }
    const marks = new Set(accounts.map(({ id }) => `${id}${PAST}`));
    const left = async (account: string): Promise<void> => {
      const folder = path.join(this.dir, account);
      if (!accounts.some((a) => a.id === account)) {
        await dropped(folder);
        return;
      }
      const names = await readdir(folder);
      await Promise.all(
        names
          .filter((name) => name !== this.inForce.get(account))
          .map(async (name) => {
            await dropped(path.join(folder, name));
          })
      );
    };
    const folders = await readdir(this.dir);
    await Promise.all(
      folders
        .filter((name) => !unmoved.has(name) && !marks.has(name))
        .map(async (name) => {
          try {
            await left(name);
          } catch (error) {
            told(error);
          }
        })
    );
    const lost = await Promise.all(
      accounts.map(async ({ credential, id, signedInAt }) => {
        const at = path.join(this.current(id), credential);
        try {
          return signedInAt !== null && !(await hasSignIn(at)) ? [id] : [];
        } catch (error) {
          told(error);
          return [id];
        }
      })
    );
    return lost.flat();
  }

  // The server's first version with subscriptions kept an account's one sign-in
  // in the account's folder itself. That folder becomes the one in force, whole.
  // A server that stops between the moves finishes them at its next start.
  private async moved({ credential, id, signedInAt }: Recorded): Promise<void> {
    if (signedInAt === null) {
      return;
    }
    const account = this.of(id);
    const moving = `${account}${MOVING}`;
    const folder = path.join(account, String(signedInAt));
    if (
      (await kindOf(folder)) !== undefined ||
      (await kindOf(`${account}${PAST}`)) !== undefined
    ) {
      return;
    }
    if ((await kindOf(path.join(account, credential))) === "file") {
      await rename(account, moving);
    }
    if ((await kindOf(moving)) === "folder") {
      await mkdir(account, { mode: 0o700, recursive: true });
      await rename(moving, folder);
    }
  }

  // What is left of the first version, or of a move, beside a recorded sign-in:
  // if it can't go, a later start would take it for a move to finish. A mark
  // beside the account's folder says it is not, for as long as there is any. The
  // mark is not in that folder, which may be what can't be written.
  private async past({ credential, id }: Recorded): Promise<void> {
    const account = this.of(id);
    const olds = [path.join(account, credential), `${account}${MOVING}`];
    const kinds = await Promise.all(olds.map(kindOf));
    await (kinds.every((kind) => kind === undefined)
      ? drop(`${account}${PAST}`)
      : writeFile(`${account}${PAST}`, "", { mode: 0o600 }));
  }

  private of(account: string): string {
    if (!ACCOUNT.test(account)) {
      throw new Error("not an account of this installation");
    }
    return path.join(this.dir, account);
  }

  current(account: string): string {
    return path.join(this.of(account), this.inForce.get(account) ?? NONE);
  }

  // Where a sign-in is made, on the same disk as the one it may replace.
  apart(account: string, attempt: string): string {
    return path.join(this.of(account), `new-${attempt}`);
  }

  async place(account: string, from: string, at: number): Promise<Placed> {
    const folder = path.join(this.of(account), String(at));
    await rename(from, folder);
    const old = this.inForce.get(account);
    this.inForce.set(account, String(at));
    return {
      folder,
      ...(old === undefined ? {} : { old: path.join(this.of(account), old) }),
      undo: () => {
        if (old === undefined) {
          this.inForce.delete(account);
        } else {
          this.inForce.set(account, old);
        }
      },
    };
  }

  // The folder stays while `work` lasts, whatever takes its place. What comes of
  // `work` stands even when the folder can't go after it.
  async using<T>(folder: string, work: () => Promise<T>): Promise<T> {
    this.uses.set(folder, (this.uses.get(folder) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = (this.uses.get(folder) ?? 1) - 1;
      if (left > 0) {
        this.uses.set(folder, left);
      } else {
        this.uses.delete(folder);
        if (this.leaving.delete(folder)) {
          await dropped(folder);
        }
      }
    }
  }

  // Now, or once nobody uses it.
  async drop(folder: string): Promise<void> {
    if (this.uses.has(folder)) {
      this.leaving.add(folder);
    } else {
      await drop(folder);
    }
  }

  async remove(account: string): Promise<void> {
    this.inForce.delete(account);
    await drop(this.of(account));
    await drop(`${this.of(account)}${PAST}`);
  }
}
