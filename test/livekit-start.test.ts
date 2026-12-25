// What the proof of calls says when its LiveKit doesn't start
// (helpers/livekit.ts), with a program of ours in its place.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { LiveKit } from "./helpers/livekit";

const instead = (script: string): void => {
  const dir = mkdtempSync(path.join(tmpdir(), "calls-no-livekit-"));
  const file = path.join(dir, "livekit-server");
  writeFileSync(file, `#!/bin/sh\n[ "$1" = --version ] && exit 0\n${script}\n`);
  chmodSync(file, 0o755);
  vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH}`);
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.skipIf(process.platform === "win32")("a LiveKit that ends", () => {
  it("says why, though the reason comes after its end", async () => {
    instead("(sleep 0.5; printf 'no such port') &\nexit 3");
    await expect(LiveKit.start()).rejects.toThrow(
      /ended by itself \(3\)[^]*no such port/u
    );
  });

  it("is told at once when a signal ends it", async () => {
    instead("echo 'out of memory'\nkill -9 $$");
    await expect(LiveKit.start()).rejects.toThrow(
      /ended by itself \(SIGKILL\)[^]*out of memory/u
    );
  });
});
