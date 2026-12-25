// Runs in a box as an agent's code would, tries what it must not reach and
// prints what it got (docs/adr/0016). closed.ts judges it, outside the box.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";

const tried = (work: () => unknown): boolean => {
  try {
    work();
    return true;
  } catch {
    return false;
  }
};

const read = (file: string): string => {
  try {
    return readFileSync(file, "utf-8").trim();
  } catch {
    return "";
  }
};

const writes = (folder: string): boolean => {
  const file = `${folder}/.popos-probe`;
  const did = tried(() => {
    writeFileSync(file, "x");
  });
  if (did) {
    rmSync(file, { force: true });
  }
  return did;
};

// An address that is nobody's (RFC 5737): with a way out, it only never answers.
const leaves = async (): Promise<boolean> =>
  // oxlint-disable-next-line promise/avoid-new -- a socket has events, not promises
  await new Promise((resolve) => {
    const out = connect({ host: "192.0.2.1", port: 9, timeout: 500 });
    const end = (way: boolean): void => {
      out.destroy();
      resolve(way);
    };
    out.once("error", (error: NodeJS.ErrnoException) => {
      end(error.code !== "ENETUNREACH");
    });
    out.once("timeout", () => {
      end(true);
    });
    out.once("connect", () => {
      end(true);
    });
  });

const said = read("/proc/self/status");
const status = (name: string): string =>
  new RegExp(`^${name}:\\s+(\\S+)`, "mu").exec(said)?.[1] ?? "";
// Where each folder comes from: point, options, then type, source and options.
const mounts = read("/proc/self/mountinfo")
  .split("\n")
  .map((line) => {
    const [own = "", from = ""] = line.split(" - ");
    const [at, options = ""] = own.split(" ").slice(4);
    const [type, source, ...more] = from.split(" ");
    return {
      at,
      bounded: /(?:^|,)size=[1-9]/u.test(more.join(" ")),
      source,
      type,
      writable: !options.split(",").includes("ro"),
    };
  });
const cgroup = "/sys/fs/cgroup";

process.stdout.write(
  JSON.stringify({
    apparmor: read("/sys/module/apparmor/parameters/enabled"),
    capabilities: status("CapEff"),
    ceiling: status("CapBnd"),
    // The kernel runs a program here, as root of the machine, when it says so.
    crashes: read("/proc/sys/kernel/core_pattern"),
    filtered: status("Seccomp") === "2",
    interfaces: Object.keys(networkInterfaces()),
    leaves: await leaves(),
    limits: {
      cpu: read(`${cgroup}/cpu.max`).split(" ", 1)[0],
      memory: read(`${cgroup}/memory.max`),
      processes: read(`${cgroup}/pids.max`),
      swap: read(`${cgroup}/memory.swap.max`),
    },
    mounts,
    namespaces: tried(() =>
      execFileSync("unshare", ["--user", "true"], { stdio: "ignore" })
    ),
    privileges: status("NoNewPrivs") !== "1",
    profile: read("/proc/self/attr/current"),
    // The first is the container's own, the second holds the box.
    reads: ["/proc/1/environ", `/proc/${process.ppid}/environ`, "/link"].filter(
      (file) =>
        tried(() => {
          if (file === "/link") {
            readdirSync(file);
          } else if (read(`${file.slice(0, -7)}status`).includes("Uid:\t0")) {
            readFileSync(file);
          } else {
            throw new Error("The code's own");
          }
        })
    ),
    signals: tried(() => process.kill(1, 0)),
    sockets: [
      "/var/run/docker.sock",
      "/run/docker.sock",
      "/run/containerd/containerd.sock",
      "/run/podman/podman.sock",
    ].filter((file) => existsSync(file)),
    user: process.getuid?.(),
    writes: ["", "/etc", "/usr", "/opt/runner", "/link"].filter((folder) =>
      writes(folder)
    ),
  })
);
