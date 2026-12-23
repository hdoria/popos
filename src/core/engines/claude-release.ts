// Claude Code as Anthropic publishes it, fetched by the installation itself
// (docs/adr/0012): the server's image doesn't carry it, since its license
// doesn't let others hand it out. One version, checked against the hash in its
// release's manifest, whose signature was verified when the version was picked.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const CLAUDE_VERSION = "2.1.356";
const FROM = "https://downloads.claude.ai/claude-code-releases";
const FETCH_MS = 15 * 60_000;

export interface Release {
  url: string;
  sha256: string;
  size: number;
}

const RELEASES: Readonly<Record<string, Release>> = {
  arm64: {
    sha256: "2efbdee23bb8df854289dd31c3a52cb898038fc076142d737e514508b56842b2",
    size: 350_611_016,
    url: `${FROM}/${CLAUDE_VERSION}/linux-arm64/claude`,
  },
  x64: {
    sha256: "556830751c7013615cc6a1effdffc6fa8b6f7e851ac618426c58cc319fff68bc",
    size: 326_394_544,
    url: `${FROM}/${CLAUDE_VERSION}/linux-x64/claude`,
  },
};

async function hashOf(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

// Written beside its name, and given it only once it is whole and is the one
// expected.
export async function download(
  release: Release,
  file: string,
  signal: AbortSignal
): Promise<void> {
  const part = `${file}.part`;
  try {
    const res = await fetch(release.url, { redirect: "error", signal });
    if (!res.ok || res.body === null) {
      throw new Error(`Claude Code could not be fetched (${res.status})`);
    }
    const hash = createHash("sha256");
    let size = 0;
    const check = new Transform({
      transform(piece: Buffer, _encoding, done) {
        size += piece.length;
        hash.update(piece);
        done(
          size > release.size
            ? new Error("Claude Code is not the size its release says")
            : null,
          piece
        );
      },
    });
    await pipeline(res.body, check, createWriteStream(part, { mode: 0o600 }), {
      signal,
    });
    if (hash.digest("hex") !== release.sha256) {
      throw new Error("Claude Code is not the one its release says");
    }
    await chmod(part, 0o500);
    await rename(part, file);
  } finally {
    await rm(part, { force: true });
  }
}

// The program's path, fetching it the first time. Checked once per server; a
// failure is asked again by the next caller.
export function claudeProgram(
  dir: string,
  release: Release | undefined = RELEASES[process.arch]
): () => Promise<string> {
  const name = `claude-${CLAUDE_VERSION}`;
  const file = path.join(dir, name);
  let ready: Promise<string> | undefined;
  const get = async (): Promise<string> => {
    if (release === undefined) {
      throw new Error(`Claude Code has no release for ${process.arch}`);
    }
    await mkdir(dir, { mode: 0o700, recursive: true });
    if (!existsSync(file) || (await hashOf(file)) !== release.sha256) {
      await download(release, file, AbortSignal.timeout(FETCH_MS));
    }
    // The versions before this one.
    const files = await readdir(dir);
    const others = files.filter((f) => f !== name);
    await Promise.all(
      others.map(async (f) => {
        await rm(path.join(dir, f), { force: true });
      })
    );
    return file;
  };
  return async () => {
    ready ??= get();
    try {
      return await ready;
    } catch (error) {
      ready = undefined;
      throw error;
    }
  };
}
