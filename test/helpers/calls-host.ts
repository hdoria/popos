// What the Docker proofs of calls share (calls-host-docker.test.ts and
// calls-installed-docker.test.ts): the voice service's image, the commands as an
// operator runs them, and Docker itself.
import { execFile, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { build } from "vite";

import { projectOf } from "../../ops/calls-host";
import { dockerEnv } from "../../ops/new-client";
import { shown } from "./ops-output";

const REPO = path.join(import.meta.dirname, "..", "..");

export const docker = async (...args: string[]): Promise<string> =>
  await new Promise((resolve, reject) => {
    const env = dockerEnv(process.env);
    const limits = { maxBuffer: 2 ** 24, timeout: 120_000 };
    execFile("docker", args, { env, ...limits }, (error, stdout) => {
      if (error) {
        reject(new Error(error.message, { cause: error }));
      } else {
        resolve(stdout.trim());
      }
    });
  });

// What a program said, most of which is in its error output.
export const logs = async (name: string): Promise<string> =>
  await new Promise((resolve, reject) => {
    const limits = { maxBuffer: 2 ** 24, timeout: 30_000 };
    execFile(
      "docker",
      ["logs", name],
      { env: dockerEnv(process.env), ...limits },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(error.message, { cause: error }));
        } else {
          resolve(`${stdout}${stderr}`);
        }
      }
    );
  });

// Already gone is as good.
export const quiet = async (...args: string[]): Promise<void> => {
  try {
    await docker(...args);
  } catch {
    // The next run makes others, under other names.
  }
};

export const container = (slug: string, service: string): string =>
  `${projectOf(slug)}-${service}-1`;

export interface Said {
  code: number | null;
  out: string;
}

// With `until`, it is killed as soon as it says that.
export const operator = async (
  command: string,
  args: string[],
  until?: string
): Promise<Said> =>
  await new Promise((resolve, reject) => {
    const child = spawn(
      "npx",
      ["-y", "tsx@4.23.16", `ops/${command}.ts`, ...args],
      {
        cwd: REPO,
        detached: true,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let out = "";
    const hear = (data: Buffer): void => {
      out += data.toString();
      if (
        until !== undefined &&
        out.includes(until) &&
        child.pid !== undefined
      ) {
        process.kill(-child.pid, "SIGKILL");
      }
    };
    child.stdout.on("data", hear);
    child.stderr.on("data", hear);
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, out });
    });
  });

// What it said, once it worked.
export const worked = async (
  command: string,
  args: string[]
): Promise<string> => {
  const { code, out } = await operator(command, args);
  if (code !== 0) {
    throw new Error(`${command} ended with ${code}, and ${shown(out)}`);
  }
  return out;
};

// The voice service's repository is private, so an image of its stand-in takes
// its place. CALLS_VOICE_IMAGE=<ref> gives the real one.
export const voiceImage = async (
  tag: string,
  dir: string
): Promise<{ drop?: () => Promise<void>; ref: string }> => {
  const real = process.env.CALLS_VOICE_IMAGE ?? "";
  if (real !== "") {
    return { ref: real };
  }
  await build({
    build: {
      lib: {
        entry: path.join(import.meta.dirname, "voice-stand-in.ts"),
        fileName: "voice",
        formats: ["es"],
      },
      outDir: dir,
      rolldownOptions: { external: /^node:/u },
    },
    configFile: false,
    logLevel: "error",
  });
  writeFileSync(
    path.join(dir, "Dockerfile"),
    'FROM node:24-trixie-slim\nCOPY voice.js /voice.mjs\nCMD ["node", "/voice.mjs"]\n'
  );
  const ref = `popos-proof-voice:${tag}`;
  await docker("build", "--quiet", "--tag", ref, dir);
  return {
    drop: async () => {
      await quiet("image", "rm", ref);
    },
    ref,
  };
};
