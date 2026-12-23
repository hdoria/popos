// What the server keeps on disk after a program of its own user closed it
// (src/server/own-again.ts).
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ownAgain } from "../src/server/own-again";

const fixed = vi.hoisted(() => new Set<unknown>());

// One mounted to be read alone, whose mode nobody changes.
vi.mock(import("node:fs"), async (original) => {
  const fs = await original();
  return {
    ...fs,
    chmodSync: (file, to) => {
      if (fixed.has(file)) {
        throw new Error("EROFS: read-only file system");
      }
      fs.chmodSync(file, to);
    },
  };
});

const mode = (file: string): number => statSync(file).mode % 0o1000;

describe.runIf(process.platform !== "win32")("the server's own files", () => {
  let top = "";
  let inside = "";
  beforeEach(() => {
    top = mkdtempSync(path.join(tmpdir(), "popos-own-"));
    inside = path.join(top, "state", "ai-accounts");
    mkdirSync(inside, { recursive: true });
  });
  afterEach(() => {
    rmSync(top, { force: true, recursive: true });
  });

  it("are opened again to the server alone, however deep they were closed", () => {
    const file = path.join(inside, "kept");
    writeFileSync(file, "kept");
    for (const closed of [file, inside, path.join(top, "state")]) {
      chmodSync(closed, 0);
    }
    ownAgain(path.join(top, "state"));
    expect(mode(path.join(top, "state"))).toBe(0o700);
    expect(mode(inside)).toBe(0o700);
    expect(mode(file)).toBe(0o600);
  });

  it("go on running when they are a subscription's program, which a command beside the server passes too", () => {
    const program = path.join(inside, "claude");
    writeFileSync(program, "#!/bin/sh\nexit 0\n", { mode: 0o500 });
    ownAgain(path.join(top, "state"));
    expect(spawnSync(program).status).toBe(0);
  });

  it("stay as the operator left them when nothing is closed", () => {
    chmodSync(inside, 0o750);
    ownAgain(path.join(top, "state"));
    expect(mode(inside)).toBe(0o750);
  });

  it("keep running when they are programs, and all else they had", () => {
    const program = path.join(inside, "program");
    writeFileSync(program, "");
    chmodSync(program, 0o500);
    chmodSync(inside, 0o050);
    ownAgain(path.join(top, "state"));
    expect(mode(program)).toBe(0o700);
    expect(mode(inside)).toBe(0o750);
  });

  it("are opened though one among them can't be", () => {
    const first = path.join(inside, "a");
    const last = path.join(inside, "z");
    for (const file of [first, last]) {
      writeFileSync(file, "");
      chmodSync(file, 0o400);
    }
    fixed.add(first);
    ownAgain(path.join(top, "state"));
    fixed.clear();
    expect(mode(first)).toBe(0o400);
    expect(mode(last)).toBe(0o600);
  });

  it("never leave the folder by a link, and need not be there", () => {
    const out = path.join(top, "another's");
    writeFileSync(out, "");
    chmodSync(out, 0);
    symlinkSync(out, path.join(inside, "link"));
    ownAgain(path.join(top, "state"));
    expect(mode(out)).toBe(0);
    ownAgain(path.join(top, "missing"));
  });
});
