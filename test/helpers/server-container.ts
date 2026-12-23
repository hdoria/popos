// The server's container as a test runs something in its place: the image's
// own base, with the user and the limits of deploy/compose.yaml and no network.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { build } from "vite";

const REPO = path.join(import.meta.dirname, "..", "..");

// The base the server's image runs on: its last stage.
const base = (): string => {
  const text = readFileSync(path.join(REPO, "Dockerfile"), "utf-8");
  return text.match(/(?<=^FROM )\S+/gmu)?.at(-1) ?? "";
};

export interface ServerContainer {
  // What the container has in /proof, with the driver as driver.mjs.
  dir: string;
  // The last line it says, given `args`.
  run: (args: readonly string[], options?: readonly string[]) => string;
  close: () => void;
}

export async function serverContainer(
  driver: string
): Promise<ServerContainer> {
  // Docker's machine shares the home folder on macOS.
  const dir = realpathSync(
    mkdtempSync(path.join(homedir(), ".popos-confined-"))
  );
  chmodSync(dir, 0o755);
  await build({
    build: {
      emptyOutDir: false,
      minify: false,
      outDir: dir,
      rolldownOptions: {
        input: path.join(REPO, "test/helpers", driver),
        output: { codeSplitting: false, entryFileNames: "driver.mjs" },
      },
      ssr: true,
      target: "node24",
    },
    configFile: false,
    logLevel: "error",
    root: REPO,
    ssr: { noExternal: true },
  });
  return {
    close: () => {
      rmSync(dir, { force: true, recursive: true });
    },
    dir,
    run: (args, options = []) => {
      const { stderr, stdout } = spawnSync(
        "docker",
        [
          ..."run --rm --init --read-only --cap-drop ALL --network none".split(
            " "
          ),
          ..."--security-opt no-new-privileges:true".split(" "),
          ..."--user 10001:10001 --cpus 1 --memory 1g --pids-limit 256".split(
            " "
          ),
          ..."--tmpfs /tmp:size=128m,mode=1777".split(" "),
          ..."--tmpfs /state:uid=10001,gid=10001,mode=0700".split(" "),
          ..."--tmpfs /revocations:uid=10001,gid=10001,mode=0700".split(" "),
          ...options,
          "--volume",
          `${dir}:/proof:ro`,
          base(),
          "node",
          "/proof/driver.mjs",
          ...args,
        ],
        { encoding: "utf-8", maxBuffer: 64_000_000, timeout: 180_000 }
      );
      if (stdout === "") {
        throw new Error(`the container said nothing: ${stderr.slice(-2000)}`);
      }
      return stdout.trim().split("\n").at(-1) ?? "";
    },
  };
}
