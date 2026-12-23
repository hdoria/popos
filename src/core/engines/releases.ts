// The subscriptions' programs as their makers publish them, fetched by the
// installation itself (docs/adr/0012): the server's image carries none, since
// Claude Code's license doesn't let others hand it out. One version of each,
// checked against a hash written here when the version was picked: the one in
// Claude Code's release manifest, whose signature was verified, the one of the
// program inside Codex's archive, whose own hash its release publishes, and
// the one of Grok Build at x.ai, the same as in its package on npm.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";

import type { PlanProvider } from "../../shared/ai-accounts";
import { PLANS } from "../../shared/ai-accounts";

const CLAUDE = "2.1.356";
const CODEX = "0.172.0";
const GROK = "1.0.116";
const CLAUDE_FROM = `https://downloads.claude.ai/claude-code-releases/${CLAUDE}`;
const CODEX_FROM = `https://github.com/openai/codex/releases/download/rust-v${CODEX}`;
const GROK_FROM = `https://x.ai/cli/grok-${GROK}`;
const FETCH_MS = 15 * 60_000;

// Of the program itself, once out of its archive.
export interface Release {
  url: string;
  sha256: string;
  size: number;
}

const claude: Readonly<Record<string, Release>> = {
  arm64: {
    sha256: "2efbdee23bb8df854289dd31c3a52cb898038fc076142d737e514508b56842b2",
    size: 350_611_016,
    url: `${CLAUDE_FROM}/linux-arm64/claude`,
  },
  x64: {
    sha256: "556830751c7013615cc6a1effdffc6fa8b6f7e851ac618426c58cc319fff68bc",
    size: 326_394_544,
    url: `${CLAUDE_FROM}/linux-x64/claude`,
  },
};

const codex: Readonly<Record<string, Release>> = {
  arm64: {
    sha256: "28c24ad7fb3bf29c95cd66a12e72d2219f06170efefae8b02002ceb50e2866b9",
    size: 314_123_416,
    url: `${CODEX_FROM}/codex-aarch64-unknown-linux-musl.zst`,
  },
  x64: {
    sha256: "ad83b94c093f0cdd8176a6bc8005a461bdf23a759863e157d40f562b8a9d664d",
    size: 321_244_472,
    url: `${CODEX_FROM}/codex-x86_64-unknown-linux-musl.zst`,
  },
};

const grok: Readonly<Record<string, Release>> = {
  arm64: {
    sha256: "a6ca2d0d93579b4f035037e791e0c2079929a4c905ce61a6fe037ce82636f07c",
    size: 186_134_128,
    url: `${GROK_FROM}-linux-aarch64`,
  },
  x64: {
    sha256: "96b7d436d7405eb8b4da5ad5fd9f97c900b8d63175682aa41db119a5ec1c29c0",
    size: 217_900_104,
    url: `${GROK_FROM}-linux-x86_64`,
  },
};

const PROGRAMS: Record<
  PlanProvider,
  { name: string; releases: Readonly<Record<string, Release>>; version: string }
> = {
  anthropic: { name: "claude", releases: claude, version: CLAUDE },
  openai: { name: "codex", releases: codex, version: CODEX },
  xai: { name: "grok", releases: grok, version: GROK },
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
    const res = await fetch(release.url, { signal });
    if (!res.ok || res.body === null) {
      throw new Error(`the program could not be fetched (${res.status})`);
    }
    const hash = createHash("sha256");
    let size = 0;
    const check = new Transform({
      transform(piece: Buffer, _encoding, done) {
        size += piece.length;
        hash.update(piece);
        done(
          size > release.size
            ? new Error("the program is not the size its release says")
            : null,
          piece
        );
      },
    });
    const to = createWriteStream(part, { mode: 0o600 });
    await (release.url.endsWith(".zst")
      ? pipeline(res.body, createZstdDecompress(), check, to, { signal })
      : pipeline(res.body, check, to, { signal }));
    if (hash.digest("hex") !== release.sha256) {
      throw new Error("the program is not the one its release says");
    }
    await chmod(part, 0o500);
    await rename(part, file);
  } finally {
    await rm(part, { force: true });
  }
}

// The program's path, fetching it the first time. Checked once per server; a
// failure is asked again by the next caller.
export function published(
  provider: PlanProvider,
  dir: string,
  release: Release | undefined = PROGRAMS[provider].releases[process.arch]
): () => Promise<string> {
  const { name, version } = PROGRAMS[provider];
  const file = path.join(dir, `${name}-${version}`);
  let ready: Promise<string> | undefined;
  const get = async (): Promise<string> => {
    if (release === undefined) {
      throw new Error(
        `${PLANS[provider].program} has no release for ${process.arch}`
      );
    }
    await mkdir(dir, { mode: 0o700, recursive: true });
    if (!existsSync(file) || (await hashOf(file)) !== release.sha256) {
      await download(release, file, AbortSignal.timeout(FETCH_MS));
    }
    // Its versions before this one.
    const files = await readdir(dir);
    const others = files.filter(
      (f) => f.startsWith(`${name}-`) && f !== path.basename(file)
    );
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
