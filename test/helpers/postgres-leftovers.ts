import { randomUUID } from "node:crypto";
import { readlinkSync } from "node:fs";
import { hostname } from "node:os";

type Docker = (args: string[]) => Promise<string>;

const RUN_LABEL = "postgres-proof.run";

// Where a process id means something. Two systems can share a host name and a Docker, such as Windows and its WSL,
// or a machine and a sandbox on it, and neither sees the other's processes.
const pidSpace = (): string => {
  if (process.platform !== "linux") {
    return process.platform;
  }
  try {
    return `linux:${readlinkSync("/proc/self/ns/pid")}`;
  } catch {
    // Unknown, so equal to no other.
    return `linux:${randomUUID()}`;
  }
};
const place = `${pidSpace()}@${hostname()}`;

// The test process a proof belongs to, as <pid>@<place>. Processes that a test starts inherit it. A proof made by
// scripts/postgres-proof.ts has none, since it outlives its command.
process.env.POSTGRES_PROOF_RUN ??=
  process.env.VITEST === undefined ? "" : `${process.pid}@${place}`;
const owner = process.env.POSTGRES_PROOF_RUN;

export const ownerLabel =
  owner === "" ? [] : ["--label", `${RUN_LABEL}=${owner}`];

// A process somewhere else can't be asked, so it counts as running, and so does one of another person.
const hasEnded = (label: string): boolean => {
  const [pid] = label.split("@", 1);
  if (label !== `${pid}@${place}`) {
    return false;
  }
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
};

const columns = (name: string): string[] => [
  "--filter",
  `label=${RUN_LABEL}`,
  "--format",
  `${name}\t{{.Label "${RUN_LABEL}"}}`,
];

const ofEndedRuns = (rows: string): string[] =>
  rows.split("\n").flatMap((row) => {
    const [name = "", label = ""] = row.split("\t");
    return name.startsWith("postgres-proof-") && hasEnded(label) ? [name] : [];
  });

// Best effort. Another run may be removing the same ones, and the next proof tries again.
const removeEnded = async (
  docker: Docker,
  list: string[],
  remove: string[]
): Promise<void> => {
  try {
    const names = ofEndedRuns(await docker(list));
    if (names.length > 0) {
      await docker([...remove, ...names]);
    }
  } catch {
    // Whatever stays has no effect on the proof being prepared.
  }
};

// Removes the servers and volumes of test processes that ended without cleaning up. A run killed on a time limit or
// stopped by hand never reaches its afterAll, and one whose setup failed can stop in the middle of it.
export const removeLeftovers = async (docker: Docker): Promise<void> => {
  await removeEnded(
    docker,
    ["ps", "--all", ...columns("{{.Names}}")],
    ["rm", "--force", "--volumes"]
  );
  await removeEnded(
    docker,
    ["volume", "ls", ...columns("{{.Name}}")],
    ["volume", "rm"]
  );
};
