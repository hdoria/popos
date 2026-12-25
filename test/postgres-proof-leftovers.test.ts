// A test run that is killed never reaches its afterAll, so its PostgreSQL servers would stay until someone removed
// them by hand. The next proof removes them. A stand-in `docker` records what it is asked, so no Docker is needed.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const here =
  process.platform === "linux"
    ? `linux:${readlinkSync("/proc/self/ns/pid")}@${hostname()}`
    : `${process.platform}@${hostname()}`;
const endedPid = (): number =>
  spawnSync(process.execPath, ["--version"]).pid ?? 0;

// The stand-in answers `ps` and `volume ls` from files, and refuses `run`, which ends the preparation there.
const STAND_IN = `#!/bin/sh
printf '%s\\n' "$*" >> "$STAND_IN_DIR/calls"
case "$1 $2" in
  "ps --all") cat "$STAND_IN_DIR/containers" ;;
  "volume ls") cat "$STAND_IN_DIR/volumes" ;;
  "container inspect") echo "Error: No such container" >&2; exit 1 ;;
  "volume inspect") echo "$STAND_IN_PROOF" ;;
  "rm --force") [ -z "$STAND_IN_BUSY" ] || { echo "removal is already in progress" >&2; exit 1; } ;;
  "run --detach") echo "no server in this test" >&2; exit 1 ;;
esac
`;

describe.skipIf(process.platform === "win32")(
  "what a killed test run left behind",
  () => {
    let dir = "";
    const calls = (): string[] =>
      readFileSync(path.join(dir, "calls"), "utf-8").trim().split("\n");

    const prepare = async (rows: { name: string; run: string }[]) => {
      const lines = (suffix: string): string =>
        rows.map(({ name, run }) => `${name}${suffix}\t${run}\n`).join("");
      writeFileSync(path.join(dir, "containers"), lines(""));
      writeFileSync(path.join(dir, "volumes"), lines("-data"));
      const { ensureRoot, prepareProof } =
        await import("./helpers/postgres-proof");
      const root = mkdtempSync(path.join(dir, "proof-"));
      vi.stubEnv("STAND_IN_PROOF", ensureRoot(root).id);
      await expect(prepareProof(root)).rejects.toThrow(/no server in this/u);
    };

    beforeEach(() => {
      vi.resetModules();
      dir = mkdtempSync(path.join(tmpdir(), "stand-in-"));
      writeFileSync(path.join(dir, "docker"), STAND_IN);
      chmodSync(path.join(dir, "docker"), 0o755);
      vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH ?? ""}`);
      vi.stubEnv("STAND_IN_DIR", dir);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("removes the servers and volumes of a run that ended, and no others", async () => {
      await prepare([
        { name: "postgres-proof-ended-alpha", run: `${endedPid()}@${here}` },
        { name: "postgres-proof-live-alpha", run: `${process.pid}@${here}` },
        {
          name: "postgres-proof-elsewhere-alpha",
          run: `${endedPid()}@${here}-2`,
        },
        // The same host name, where this process id says nothing.
        {
          name: "postgres-proof-wsl-alpha",
          run: `${endedPid()}@linux:pid:[1]@${hostname()}`,
        },
        {
          name: "postgres-proof-windows-alpha",
          run: `${endedPid()}@win32@${hostname()}`,
        },
        // Running, and not this person's to ask about.
        { name: "postgres-proof-system-alpha", run: `1@${here}` },
        { name: "postgres-proof-command-alpha", run: "" },
        { name: "someone-elses", run: `${endedPid()}@${here}` },
      ]);
      expect(
        calls().filter((call) => /^(?:volume )?rm /u.test(call))
      ).toStrictEqual([
        "rm --force --volumes postgres-proof-ended-alpha",
        "volume rm postgres-proof-ended-alpha-data",
      ]);
    });

    it("marks the server and volume it makes with the test run that owns them", async () => {
      await prepare([]);
      const made = calls().filter((call) =>
        /^(?:run|volume create) /u.test(call)
      );
      const owner = /postgres-proof\.run=(?<pid>\d+)@(?<place>\S+)/u;
      expect(made).not.toHaveLength(0);
      for (const call of made) {
        const { pid, place } = owner.exec(call)?.groups ?? {};
        expect(place).toBe(here);
        expect(() => process.kill(Number(pid), 0)).not.toThrow();
      }
    });

    it("gives no owner to a proof made by the command, which outlives its process", async () => {
      vi.stubEnv("VITEST", undefined);
      vi.stubEnv("POSTGRES_PROOF_RUN", undefined);
      await prepare([]);
      expect(calls().filter((call) => call.includes("run="))).toStrictEqual([]);
    });

    it("prepares all the same when another run is already removing them", async () => {
      vi.stubEnv("STAND_IN_BUSY", "1");
      await prepare([
        { name: "postgres-proof-ended-alpha", run: `${endedPid()}@${here}` },
      ]);
      expect(calls()).toContain("volume rm postgres-proof-ended-alpha-data");
      expect(
        calls().some((call) => call.startsWith("run --detach"))
      ).toBeTruthy();
    });
  }
);
