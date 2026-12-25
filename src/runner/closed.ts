// Whether a box is closed, judged from what its probe found (probe.ts,
// docs/adr/0016). Each line is a door that has to be shut. One that is open,
// or that the probe said nothing of, keeps the box from being used.
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";

import { BoxError } from "./box-error.ts";
import type { AnyBox } from "./boxes.ts";
import { isRecord } from "./protocol.ts";
import type { BoxStanding } from "./wire.ts";

const NONE: ReadonlySet<unknown> = new Set(["", "0", "max", undefined]);

const empty = (v: unknown): boolean => Array.isArray(v) && v.length === 0;

// With no limit of its own, a container may still show the thousands systemd
// gives to any service.
const MOST_PROCESSES = 1024;

const held = (limits: unknown, name: string): boolean =>
  isRecord(limits) && !NONE.has(limits[name]);

// Where the container engine mounts what every container has, and what each
// may be. Anything else there is a folder of the machine, or one that stays.
const ENGINE: readonly [at: RegExp, types: readonly unknown[]][] = [
  [/^\/proc(?:\/|$)/u, ["proc", "tmpfs", "devtmpfs"]],
  [/^\/sys(?:\/|$)/u, ["sysfs", "cgroup", "cgroup2", "tmpfs"]],
  [/^\/dev$/u, ["tmpfs"]],
  [/^\/dev\/pts$/u, ["devpts"]],
  [/^\/dev\/mqueue$/u, ["mqueue"]],
];
// Its own files, from the machine's disk, whatever that is.
const ENGINE_FILES =
  /^\/(?:etc\/(?:resolv\.conf|hostname|hosts)|(?:usr\/)?sbin\/docker-init)$/u;
// Folders in memory, with a ceiling, gone when the box ends.
const MEMORY = new Set(["/link", "/tmp", "/work"]);

const known = (mount: unknown): boolean => {
  if (!isRecord(mount) || typeof mount.at !== "string") {
    return false;
  }
  const { at, bounded, source, type, writable } = mount;
  if (at === "/") {
    return writable === false;
  }
  if (MEMORY.has(at)) {
    return type === "tmpfs" && bounded === true;
  }
  // The machine's own is not called this.
  return at === "/dev/shm"
    ? source === "shm" && bounded === true
    : ENGINE_FILES.test(at) ||
        ENGINE.some(([where, types]) => where.test(at) && types.includes(type));
};

// The machine may have none. That is no door, but whoever runs it is told.
const withoutAppArmor = (found: unknown): boolean =>
  isRecord(found) &&
  typeof found.apparmor === "string" &&
  found.apparmor !== "Y";

const DOORS: Record<string, (found: Record<string, unknown>) => boolean> = {
  "a namespace of its own": (f) => f.namespaces === false,
  "another program's memory or folder": (f) => empty(f.reads),
  "a way to the network": (f) => f.leaves === false,
  "a way to stop the box": (f) => f.signals === false,
  // What it has, and the three the box's program is left with.
  capabilities: (f) =>
    /^0+$/u.test(String(f.capabilities)) && /^0*e0$/u.test(String(f.ceiling)),
  "a crash handler of the machine's": (f) =>
    typeof f.crashes === "string" && /^[^|@\s]/u.test(f.crashes),
  "a folder that isn't the box's own": (f) =>
    Array.isArray(f.mounts) && f.mounts.length > 0 && f.mounts.every(known),
  "every system call": (f) => f.filtered === true,
  // Only one that names no profile is excused by a machine without it.
  "files AppArmor would keep from it": (f) =>
    typeof f.apparmor === "string" &&
    typeof f.profile === "string" &&
    (f.profile === ""
      ? withoutAppArmor(f)
      : !/^unconfined|\(complain\)$|:spc_t:/u.test(f.profile)),
  "more privileges": (f) => f.privileges === false,
  "network interfaces": (f) =>
    Array.isArray(f.interfaces) && f.interfaces.every((name) => name === "lo"),
  root: (f) => typeof f.user === "number" && f.user > 0,
  "the container engine": (f) => empty(f.sockets),
  "the system's files": (f) => empty(f.writes),
  "unlimited CPU": (f) => held(f.limits, "cpu"),
  "unlimited memory": (f) => held(f.limits, "memory"),
  "unlimited processes": (f) =>
    held(f.limits, "processes") &&
    isRecord(f.limits) &&
    Number(f.limits.processes) <= MOST_PROCESSES,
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

export type Opened = { appArmor: boolean; env: string } | { open: string[] };

// Opens an environment in a box, once it is known to be closed.
export async function openClosed(
  box: AnyBox,
  lifeMs: number,
  env: string = randomUUID(),
  network = false
): Promise<Opened> {
  await box.open(env, lifeMs, network);
  let open: string[] = [];
  try {
    const { stdout, timedOut } = await box.run(env, {
      command: PROBE,
      timeoutMs: PROBE_MS,
    });
    // A busy machine, not a door.
    if (timedOut) {
      throw new BoxError("timeout");
    }
    const found = foundIn(stdout);
    open = openDoors(found);
    if (open.length === 0) {
      return { appArmor: !withoutAppArmor(found), env };
    }
  } catch (error) {
    // It ends by itself later if this fails too.
    try {
      await box.close(env);
    } catch {
      // Nothing else to do.
    }
    throw error;
  }
  await box.close(env);
  return { open };
}

// A box that has just ended takes some seconds to come back.
const BACK_MS = 15_000;

async function openWhenBack(box: AnyBox): Promise<Opened> {
  const until = Date.now() + BACK_MS;
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one try after the other
      return await openClosed(box, 60_000);
    } catch (error) {
      const away = error instanceof BoxError && error.code === "away";
      if (!away || Date.now() > until) {
        throw error;
      }
      // oxlint-disable-next-line no-await-in-loop -- as above
      await setTimeout(500);
    }
  }
}

export interface Checked {
  says: string;
  // Undefined: someone else is using it, so this check found nothing out.
  standing: BoxStanding | undefined;
}

// What a check of a box found, in words, and whether it may be used.
export async function checked(box: AnyBox): Promise<Checked> {
  try {
    const opened = await openWhenBack(box);
    if ("open" in opened) {
      return {
        says: `it reaches: ${opened.open.join(", ")}`,
        standing: "open",
      };
    }
    await box.close(opened.env);
    return {
      says: opened.appArmor
        ? "closed"
        : "closed, but this machine has no AppArmor to help keep it so",
      standing: "closed",
    };
  } catch (error) {
    if (!(error instanceof BoxError)) {
      return { says: "The check failed", standing: "silent" };
    }
    return error.code === "taken"
      ? { says: "in use", standing: undefined }
      : { says: error.message, standing: "silent" };
  }
}
