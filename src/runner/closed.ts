// Whether a box is closed, judged from what its probe found (probe.ts,
// docs/adr/0015). Each line is a door that has to be shut. One that is open,
// or that the probe said nothing of, keeps the box from being used.
import { randomUUID } from "node:crypto";

import { BoxError } from "./box-error.ts";
import type { Box } from "./boxes.ts";
import { isRecord } from "./protocol.ts";

const NONE: ReadonlySet<unknown> = new Set(["", "0", "max", undefined]);

const empty = (v: unknown): boolean => Array.isArray(v) && v.length === 0;

const held = (limits: unknown, name: string): boolean =>
  isRecord(limits) && !NONE.has(limits[name]);

const DOORS: Record<string, (found: Record<string, unknown>) => boolean> = {
  "a namespace of its own": (f) => f.namespaces === false,
  "another program's memory or folder": (f) => empty(f.reads),
  "a way to the network": (f) => f.leaves === false,
  "a way to stop the box": (f) => f.signals === false,
  capabilities: (f) => /^0+$/u.test(String(f.capabilities)),
  "every system call": (f) => f.filtered === true,
  "more privileges": (f) => f.privileges === false,
  "network interfaces": (f) =>
    Array.isArray(f.interfaces) && f.interfaces.every((name) => name === "lo"),
  root: (f) => typeof f.user === "number" && f.user > 0,
  "the container engine": (f) => empty(f.sockets),
  "the system's files": (f) => empty(f.writes),
  "unlimited CPU": (f) => held(f.limits, "cpu"),
  "unlimited memory": (f) => held(f.limits, "memory"),
  "unlimited processes": (f) => held(f.limits, "processes"),
  "unlimited swap": (f) =>
    isRecord(f.limits) && ["", "0"].includes(String(f.limits.swap)),
};

// The doors found open, by name. Empty: the box is closed.
export const openDoors = (found: unknown): string[] =>
  Object.entries(DOORS).flatMap(([door, shut]) =>
    isRecord(found) && shut(found) ? [] : [door]
  );

const PROBE = "node /opt/runner/probe.ts";
const PROBE_MS = 15_000;

const foundIn = (stdout: string): unknown => {
  try {
    const found: unknown = JSON.parse(stdout);
    return found;
  } catch {
    return undefined;
  }
};

// Opens an environment in a box, once it is known to be closed.
export async function openClosed(
  box: Box,
  lifeMs: number,
  env: string = randomUUID()
): Promise<{ env: string } | { open: string[] }> {
  await box.open(env, lifeMs);
  const { stdout } = await box.run(env, {
    command: PROBE,
    timeoutMs: PROBE_MS,
  });
  const open = openDoors(foundIn(stdout));
  if (open.length === 0) {
    return { env };
  }
  await box.close();
  return { open };
}

// What is wrong with a box, or nothing.
export async function problemOf(box: Box): Promise<string | undefined> {
  try {
    const opened = await openClosed(box, 60_000);
    if ("open" in opened) {
      return `it reaches: ${opened.open.join(", ")}`;
    }
    await box.close();
    return undefined;
  } catch (error) {
    return error instanceof BoxError ? error.message : "The check failed";
  }
}
