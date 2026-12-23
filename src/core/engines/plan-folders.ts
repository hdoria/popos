// Where each subscription's program keeps its sign-in (docs/adr/0012). An
// account has a folder of its own and, in it, one for each sign-in: the one in
// force is named by when it was recorded, and one being made has a folder
// apart, which takes its place only once it is recorded. Whatever is given up
// never touches what the account had. Nothing here opens a program's files.
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

// Ours, and a single name: it becomes a folder's.
const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,63}$/u;
// Of an account nobody ever signed in to: its program says so itself.
const NONE = "0";

const drop = async (folder: string): Promise<void> => {
  await rm(folder, { force: true, recursive: true });
};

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
  // stopped half way may have left one that nothing recorded.
  async open(
    accounts: readonly { id: string; signedInAt: number | null }[]
  ): Promise<void> {
    await mkdir(this.dir, { mode: 0o700, recursive: true });
    for (const { id, signedInAt } of accounts) {
      if (signedInAt !== null) {
        this.inForce.set(id, String(signedInAt));
      }
    }
    const left = async (account: string): Promise<void> => {
      const folder = path.join(this.dir, account);
      if (!accounts.some((a) => a.id === account)) {
        await drop(folder);
        return;
      }
      const names = await readdir(folder);
      await Promise.all(
        names
          .filter((name) => name !== this.inForce.get(account))
          .map(async (name) => {
            await drop(path.join(folder, name));
          })
      );
    };
    const folders = await readdir(this.dir);
    await Promise.all(folders.map(left));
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

  // The folder stays while `work` lasts, whatever takes its place.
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
          await drop(folder);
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
  }
}
