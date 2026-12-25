// The built server (out/) on a PostgreSQL of its own, for tests that look at it
// from outside: over HTTP, in a browser or from the desktop app. What it prints
// is kept, so a test can read its whole log.
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";

import { waitFor } from "./postgres-page";
import {
  cleanProof,
  connection,
  discardRevocations,
  ensureRoot,
  ensureServer,
  freePort,
  proofInstallation,
} from "./postgres-proof";

const BUILT = path.join(import.meta.dirname, "../../out/main/server.js");

export const builtServerReady =
  process.env.POSTGRES_PROOF === "1" &&
  (process.env.GITHUB_ACTIONS === "true" || existsSync(BUILT));

export interface BuiltServer {
  admin: Pool;
  clean: () => Promise<void>;
  command: (...args: string[]) => string;
  // Everything it printed, over every start.
  log: () => string;
  start: (settings: Record<string, string>) => Promise<void>;
  // The code it ended with. Undefined: it was not running.
  stop: () => Promise<number | null | undefined>;
  // Another signal while it stops.
  signal: () => void;
  url: string;
}

const folder = (name: string): string =>
  mkdtempSync(path.join(tmpdir(), `pg-built-${name}-`));

export async function builtServer(name: string): Promise<BuiltServer> {
  const root = path.join(folder("proof"), "proof");
  mkdirSync(root);
  const made = ensureRoot(root);
  const db = proofInstallation(
    made.path,
    made.id,
    "empty",
    { id: randomUUID(), port: await freePort() },
    {
      adminPassword: randomBytes(24).toString("hex"),
      appPassword: "",
      serverKey: randomBytes(32).toString("base64"),
    }
  );
  await ensureServer(db);
  const signIn = connection(db, "admin");
  const admin = new Pool(signIn);
  admin.on("error", () => {
    // The database going down at the end is no failure.
  });
  const data = folder("data");
  const revocations = folder("registry");
  writeFileSync(path.join(data, "server.key"), db.secrets.serverKey, {
    mode: 0o600,
  });
  const port = String(await freePort());
  const address = new URL("postgres://127.0.0.1");
  address.port = String(signIn.port);
  address.username = "postgres";
  address.password = db.secrets.adminPassword;
  address.pathname = signIn.database ?? "";
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^TUCANO_|OPENAI|GEMINI/u.test(key)
      )
    ),
    TUCANO_DATA: data,
    TUCANO_DATABASE_URL: address.href,
    TUCANO_HOST: "127.0.0.1",
    TUCANO_INSTALLATION_ID: db.identity.id,
    TUCANO_INSTALLATION_NAME: name,
    TUCANO_LOCALE: "pt",
    TUCANO_PORT: port,
    TUCANO_REVOCATIONS: revocations,
  };

  let printed = "";
  let running: ChildProcess | undefined;
  let last: ChildProcess | undefined;
  const keep = (text: string): void => {
    printed += text;
  };

  const stop = async (): Promise<number | null | undefined> => {
    const child = running;
    running = undefined;
    if (child && child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    return child?.exitCode;
  };

  return {
    admin,
    clean: async () => {
      await stop();
      await admin.end();
      await cleanProof(root);
      discardRevocations(revocations);
    },
    command: (...args) =>
      execFileSync(process.execPath, [BUILT, ...args], {
        encoding: "utf-8",
        env,
        timeout: 60_000,
      }),
    log: () => printed,
    signal: () => {
      last?.kill("SIGTERM");
    },
    start: async (settings) => {
      const from = printed.length;
      const child = spawn(process.execPath, [BUILT], {
        env: { ...env, ...settings },
        stdio: ["ignore", "pipe", "pipe"],
      });
      running = child;
      last = child;
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf-8").on("data", keep);
      }
      await waitFor(
        "the server's start",
        () => {
          if (child.exitCode !== null) {
            throw new Error(`The server stopped:\n${printed.slice(from)}`);
          }
          return printed.includes("Tucano server: http", from);
        },
        60_000
      );
    },
    stop,
    url: `http://127.0.0.1:${port}`,
  };
}
