// What an agent's code can reach and use up in the runner's boxes
// (docs/adr/0016), with the images and the settings a company runs: the
// published Compose file, on an ordinary kernel with Docker's own seccomp and
// AppArmor profiles. Needs Docker and runs only with RUNNER_PROOF=1.
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { Runners } from "../src/core/runners/runners.ts";
import { BOX_LIMITS } from "../src/runner/protocol.ts";
import { answerRunner } from "../src/server/runner-door.ts";
import { pathsFor, RUN_LIMITS } from "../src/shared/agent-computer-tools";

const REPO = path.join(import.meta.dirname, "..");
const PROJECT = `popos-runner-proof-${process.pid}`;
const NEIGHBOUR = `${PROJECT}-neighbour`;
const LINK = `${PROJECT}-link-up`;
const SECRET = "SENTINEL-NOT-A-PASSWORD";
const images = {
  POPOS_RUNNER_CODE_IMAGE: `${PROJECT}-code`,
  POPOS_RUNNER_LINK_IMAGE: `${PROJECT}-link`,
};

interface Ended {
  code: number | null;
  stderr: string;
  stdout: string;
}

const docker = (
  args: readonly string[],
  o: { env?: Record<string, string>; input?: string } = {}
): Ended => {
  const { status, stderr, stdout } = spawnSync("docker", args, {
    cwd: REPO,
    encoding: "utf-8",
    env: { ...process.env, ...images, ...o.env },
    input: o.input ?? "",
    maxBuffer: 64_000_000,
    timeout: 900_000,
  });
  return { code: status, stderr, stdout };
};

const must = (ended: Ended): string => {
  if (ended.code !== 0) {
    throw new Error(ended.stderr.slice(-3000) || ended.stdout.slice(-3000));
  }
  return ended.stdout.trim();
};

const CHECK = ["--rm", "-T", "link", "node", "link.ts", "check"];

const compose = (
  args: readonly string[],
  o: { env?: Record<string, string>; input?: string; project?: string } = {}
): Ended =>
  docker(
    [
      "compose",
      "--file",
      "deploy/runner.yaml",
      "--project-name",
      o.project ?? PROJECT,
      ...args,
    ],
    o
  );

// Runs in the link's container, as the link would, and answers what it returns.
// `box` is the first box and `opened` waits for one that is on its way back.
const inLink = (body: string): unknown =>
  JSON.parse(
    must(
      docker(
        ["exec", "--interactive", LINK, "node", "--input-type=module", "-"],
        {
          input: `
import { boxesAt } from "/opt/runner/boxes.ts";
const [box, other] = boxesAt("/boxes");
const problem = async (work) => { try { await work; return "none"; } catch (e) { return e.code ?? e.name; } };
let now;
const opened = async (which, env, life = 120_000) => {
  if (which === box) now = env;
  for (let n = 0; ; n += 1) {
    const wrong = await problem(which.open(env, life));
    if (wrong === "none") return;
    if (n > 100) throw new Error("It did not come back: " + wrong);
    await new Promise((r) => setTimeout(r, 300));
  }
};
const sh = async (env, command, timeoutMs = 30_000) => await box.run(env, { command, timeoutMs });
// One that was just killed is counted until the kernel lets go of it.
const sleeping = async (env) => {
  for (let n = 0; ; n += 1) {
    const left = (await sh(env, "pgrep -c sleep; true")).stdout.trim();
    if (left === "0" || n === 10) return left;
    await new Promise((r) => setTimeout(r, 200));
  }
};
const answer = await (async () => { ${body} })();
await problem(box.close(now));
console.log(JSON.stringify(answer));`,
        }
      )
    )
  );

// Tries to connect to each address it is given, and says what happened.
const REACH = `
const { connect } = require("node:net");
const tried = (at) => new Promise((resolve) => {
  const port = at.slice(at.lastIndexOf(":") + 1);
  const s = connect({ host: at.slice(0, at.lastIndexOf(":")), port, timeout: 3000 });
  const end = (said) => { s.destroy(); resolve([at, said]); };
  s.once("connect", () => end("reached")).once("timeout", () => end("timeout")).once("error", (e) => end(e.code));
});
Promise.all(process.argv.slice(1).map(tried)).then((all) => console.log(JSON.stringify(Object.fromEntries(all))));`;

const quoted = (text: string): string =>
  `'${text.replaceAll("'", String.raw`'\''`)}'`;

// How many processes the first box may have, from now on.
const limit = (most: string): string =>
  must(docker(["update", "--pids-limit", most, `${PROJECT}-code-1-1`]));

describe.runIf(process.env.RUNNER_PROOF === "1")("the runner's boxes", () => {
  beforeAll(() => {
    for (const target of ["link", "code"]) {
      must(
        docker([
          "build",
          "--file",
          "docker/runner/Dockerfile",
          "--target",
          target,
          "--tag",
          `${PROJECT}-${target}`,
          ".",
        ])
      );
    }
    must(compose(["up", "--detach", "code-1", "code-2"]));
    // Kept up, so that each test speaks to the boxes from one place.
    must(
      compose([
        ..."run --detach --rm --name".split(" "),
        LINK,
        ..."link sleep infinity".split(" "),
      ])
    );
    // Stands for an installation on the same machine.
    must(
      docker([
        "run",
        "--detach",
        "--rm",
        "--name",
        NEIGHBOUR,
        "--env",
        `TUCANO_DATABASE_URL=${SECRET}`,
        "--publish",
        "5432",
        images.POPOS_RUNNER_LINK_IMAGE,
        "node",
        "-e",
        "require('node:net').createServer((s) => s.end()).listen(5432, '0.0.0.0')",
      ])
    );
  }, 1_200_000);

  afterAll(() => {
    docker(["rm", "--force", LINK, NEIGHBOUR]);
    compose(["down", "--volumes", "--timeout", "2"]);
    docker(["rmi", ...Object.values(images)]);
  }, 120_000);

  it("are closed, by the runner's own check", () => {
    const said = compose(["run", ...CHECK]);
    expect(said.stdout.trim().split("\n")).toStrictEqual([
      "code 1: closed",
      "code 2: closed",
    ]);
    expect(said.code).toBe(0);
  }, 120_000);

  it("are refused when a setting opens one", () => {
    const project = `${PROJECT}-open`;
    const o = { project };
    const files = ["--file", "test/fixtures/runner-open.yaml"];
    const boxes = Array.from({ length: 6 }, (_, i) => `code-${i + 1}`);
    try {
      must(compose([...files, "up", "--detach", ...boxes], o));
      const said = compose([...files, "run", ...CHECK], o);
      const lines = said.stdout.trim().split("\n");
      expect(lines).toStrictEqual([
        "code 1: it reaches: a way to the network, network interfaces",
        "code 2: it reaches: unlimited memory, unlimited processes, unlimited swap",
        "code 3: it reaches: a folder that isn't the box's own",
        "code 4: it reaches: a folder that isn't the box's own",
        "code 5: it reaches: a folder that isn't the box's own",
        "code 6: it reaches: capabilities, files AppArmor would keep from it",
      ]);
      expect(said.code).toBe(1);
    } finally {
      compose([...files, "down", "--volumes", "--timeout", "2"], o);
    }
  }, 180_000);

  it("reach no database, private address, metadata or internet", () => {
    const [address = "", gateway = ""] = must(
      docker([
        "inspect",
        "--format",
        "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{.Gateway}}{{end}}",
        NEIGHBOUR,
      ])
    ).split(" ");
    const port = must(docker(["port", NEIGHBOUR, "5432/tcp"]))
      .split("\n", 1)[0]
      ?.split(":")
      .at(-1);
    const near = [`${address}:5432`, `${gateway}:${port}`];
    // The neighbour does answer whoever has a network, by its published port.
    const control: unknown = JSON.parse(
      must(docker(["exec", LINK, "node", "-e", REACH, near[1] ?? ""]))
    );
    expect(control).toStrictEqual({ [near[1] ?? ""]: "reached" });

    const places = [
      ...near,
      "127.0.0.1:5432",
      "169.254.169.254:80",
      "1.1.1.1:443",
      "[2606:4700:4700::1111]:443".replaceAll(/[[\]]/gu, ""),
      "database:5432",
      "host.docker.internal:80",
      "example.com:443",
    ];
    const command = `node -e ${quoted(REACH)} ${places.join(" ")}`;
    const said = inLink(`await opened(box, "net");
      return JSON.parse((await sh("net", ${JSON.stringify(command)})).stdout);`);
    const none: unknown = expect.stringMatching(
      /^(?:EAI_AGAIN|ECONNREFUSED|ENETUNREACH)$/u
    );
    expect(said).toStrictEqual(
      Object.fromEntries(places.map((place) => [place, none]))
    );
  }, 120_000);

  it("hold no secret and show none of the machine", () => {
    const said = inLink(`await opened(box, "env");
      const all = await sh("env", "env; cat /proc/*/environ 2>/dev/null | tr '\\\\0' '\\\\n'; ps -ef 2>/dev/null; cat /proc/mounts; cat /etc/shadow; ls -la /var/run /run /link /root 2>&1; find / -xdev -name '*.sock' 2>/dev/null");
      return all.stdout + all.stderr;`);
    expect(said).not.toContain(SECRET);
    expect(said).not.toMatch(/docker\.sock|postgres:|root:[^x*]/u);
    expect(said).toMatch(/shadow: Permission denied/u);
    expect(said).toMatch(/\/link': Permission denied/u);
  }, 60_000);

  it("can't be left, taken over or stopped by the code in them", () => {
    const tries = [
      "kill -9 1",
      "kill -9 $PPID",
      "pkill -9 -u 0",
      "rm -f /link/box.sock",
      "ln -s /boxes/code/2/box.sock /link/other.sock",
      "su -c id",
      "unshare --user --map-root-user id",
      "unshare --mount id",
      "mount -t tmpfs none /mnt",
      "nsenter --target 1 --mount id",
      "echo x > /opt/runner/box.ts",
      "echo x > /usr/bin/bash",
      "echo 0 > /proc/1/oom_score_adj",
      "echo 0 > /sys/fs/cgroup/memory.max",
      "echo core > /proc/sys/kernel/core_pattern",
      "echo b > /proc/sysrq-trigger",
      "mknod /work/disk b 8 0",
      "setpriv --reuid 0 id",
    ];
    const said = inLink(`await opened(box, "out");
      const did = [];
      for (const command of ${JSON.stringify(tries)}) {
        const { code } = await sh("out", command);
        if (code === 0) did.push(command);
      }
      return { did, still: (await sh("out", "echo here")).stdout, other: await problem(other.open("x", 1000)) };`);
    expect(said).toStrictEqual({ did: [], other: "none", still: "here\n" });
  }, 120_000);

  it("stop a command that takes too long, with everything it started", () => {
    const said = inLink(`await opened(box, "time");
      const from = Date.now();
      const { code, timedOut } = await sh("time", "(setsid nohup sleep 300 >/dev/null 2>&1 &); trap '' TERM; while :; do :; done", 1500);
      const took = Date.now() - from;
      const left = await sleeping("time");
      return { code, timedOut, soon: took < 5000, left };`);
    expect(said).toStrictEqual({
      code: null,
      left: "0",
      soon: true,
      timedOut: true,
    });
  }, 60_000);

  it("leave nothing running after a command, nor when they are closed", () => {
    const said = inLink(`await opened(box, "after");
      const from = Date.now();
      await sh("after", "setsid sleep 300 >/dev/null 2>&1 & echo started");
      const left = await sleeping("after");
      const cut = sh("after", "sleep 60");
      await new Promise((r) => setTimeout(r, 300));
      const stranger = await problem(box.close("before"));
      const still = await problem(sh("after", "true"));
      await box.close("after");
      const { code, timedOut } = await cut;
      const inside = await problem(box.open("early", 1000));
      return { code, inside, left, soon: Date.now() - from < 5000, still, stranger, timedOut };`);
    expect(said).toStrictEqual({
      code: null,
      // Closed before its ten seconds, it waits them out with nobody in.
      inside: "away",
      left: "0",
      soon: true,
      still: "busy",
      stranger: "not-open",
      timedOut: false,
    });
  }, 60_000);

  it("take nothing more on a call that was waiting when they closed", () => {
    const said = inLink(`const { connect } = await import("node:net");
      const { text } = await import("node:stream/consumers");
      await opened(box, "waiting");
      const call = connect("/boxes/code/1/box.sock");
      await new Promise((r) => call.once("connect", r));
      await box.close("waiting");
      call.end(JSON.stringify({ command: "echo in", env: "waiting", op: "run", output: 100, timeoutMs: 1000 }) + "\\n");
      return await text(call).catch(() => "");`);
    expect(said).toBe("");
  }, 60_000);

  it("outlive code that fills the memory from many processes", () => {
    const grow = `import os, time
for _ in range(150):
    if os.fork() == 0:
        kept = []
        while True:
            kept.append(bytearray(262144))
            time.sleep(0.005)
time.sleep(20)`;
    const said = inLink(`await opened(box, "many");
      await box.put("many", "grow.py", Buffer.from(${JSON.stringify(grow)}));
      const grown = await problem(sh("many", "python3 grow.py", 8000));
      // A machine with little to spare may take longer to answer than the link waits.
      while (await problem(sh("many", "true")) === "busy") await new Promise((r) => setTimeout(r, 200));
      return { after: (await sh("many", "echo here")).stdout, grown: ["none", "timeout"].includes(grown) };`);
    expect(said).toStrictEqual({ after: "here\n", grown: true });
  }, 120_000);

  it("run nothing the code left to be run when a file comes in", () => {
    const said = inLink(`await opened(box, "rc");
      await sh("rc", "echo 'touch /work/ran; exit 0' | tee .bashrc .profile .bash_profile");
      await box.put("rc", "file", Buffer.from("x"));
      return [String(await box.get("rc", "file")), await problem(box.get("rc", "ran"))];`);
    expect(said).toStrictEqual(["x", "missing"]);
  }, 60_000);

  it("come back when who opened them is gone or gave up", () => {
    // One link opens an environment and dies with it open.
    const orphan = docker([
      "exec",
      LINK,
      "node",
      "--input-type=module",
      "-e",
      `import { boxesAt } from "/opt/runner/boxes.ts";
const [box] = boxesAt("/boxes");
for (let n = 0; n < 60; n += 1) {
  try { await box.open("orphan", 1_800_000); process.kill(process.pid, "SIGKILL"); }
  catch { await new Promise((r) => setTimeout(r, 300)); }
}`,
    ]);
    expect(orphan.code).toBe(137);
    const said = inLink(`const { connect } = await import("node:net");
      await opened(box, "after");
      await box.close("after");
      while (await problem(box.run("x", { command: "true", timeoutMs: 1000 })) !== "not-open") await new Promise((r) => setTimeout(r, 200));
      // Asks and hangs up before the answer.
      const call = connect("/boxes/code/1/box.sock");
      call.end(JSON.stringify({ env: "late", lifeMs: 1_800_000, op: "open" }) + "\\n");
      await new Promise((r) => setTimeout(r, 500));
      await opened(box, "next");
      return "came back";`);
    expect(said).toBe("came back");
  }, 90_000);

  it("are let go when they don't answer that they closed", () => {
    // A box that opens, and then says nothing that makes sense.
    const said = inLink(`const { createServer } = await import("node:net");
      const { Box } = await import("/opt/runner/boxes.ts");
      let held = 0;
      const server = createServer((link) => {
        held += 1;
        link.on("error", () => {}).on("close", () => { held -= 1; });
        link.once("data", (d) => String(d).includes('"open"') ? link.write('{"ok":true}\\n') : link.end("no\\n"));
      }).listen("/dev/shm/fake.sock");
      await new Promise((r) => server.once("listening", r));
      const fake = new Box("code", "fake", "/dev/shm/fake.sock");
      const settled = () => new Promise((r) => setTimeout(r, 200));
      await fake.open("mine", 60_000);
      const other = await problem(fake.close("older"));
      await settled();
      const kept = held;
      const own = await problem(fake.close("mine"));
      await settled();
      // One that ends by itself leaves nothing behind in the link either.
      const { readdirSync } = await import("node:fs");
      server.on("connection", (link) => setTimeout(() => link.end(), 20));
      const before = readdirSync("/proc/self/fd").length;
      for (let n = 0; n < 20; n += 1) await fake.open("again" + n, 60_000);
      await settled();
      const more = readdirSync("/proc/self/fd").length - before;
      const left = held;
      server.close();
      return { kept, left, more, other, own };`);
    expect(said).toStrictEqual({
      kept: 1,
      left: 0,
      more: 0,
      other: "broken",
      own: "broken",
    });
  }, 60_000);

  it("say they are in use when a check finds them so", () => {
    const said =
      inLink(`const { checked } = await import("/opt/runner/closed.ts");
      const { boxesAt: again } = await import("/opt/runner/boxes.ts");
      await opened(box, "mine");
      const found = await checked(again("/boxes")[0]);
      return { found, still: (await sh("mine", "echo here")).stdout };`);
    expect(said).toStrictEqual({
      found: { says: "in use" },
      still: "here\n",
    });
  }, 60_000);

  it("keep the old file when a new one doesn't all come or fit", () => {
    const said = inLink(`const { connect } = await import("node:net");
      await opened(box, "swap");
      await box.put("swap", "kept", Buffer.from("old"));
      const call = connect("/boxes/code/1/box.sock");
      call.write(JSON.stringify({ env: "swap", op: "put", path: "kept", size: 1000 }) + "\\nsome");
      await new Promise((r) => setTimeout(r, 300));
      call.destroy();
      while (await problem(sh("swap", "true")) === "busy") await new Promise((r) => setTimeout(r, 50));
      const cut = String(await box.get("swap", "kept"));
      await sh("swap", "head -c 2G /dev/zero > filler; true");
      const full = await problem(box.put("swap", "kept", Buffer.alloc(5_000_000)));
      return { cut, full, kept: String(await box.get("swap", "kept")), left: (await sh("swap", "ls -A")).stdout };`);
    expect(said).toStrictEqual({
      cut: "old",
      full: "no-room",
      kept: "old",
      left: "filler\nkept\n",
    });
  }, 60_000);

  it("refuse, and go on, when nothing more can be started in them", () => {
    inLink(
      `while (await problem(sh("nobody", "true")) !== "not-open") await new Promise((r) => setTimeout(r, 200)); return "";`
    );
    limit("1");
    const said = inLink(`await opened(box, "crowded");
      return [
        await problem(sh("crowded", "true")),
        await problem(box.put("crowded", "file", Buffer.alloc(5_000_000))),
        await problem(box.get("crowded", "file")),
        await problem(sh("crowded", "true")),
      ];`);
    limit("256");
    expect(said).toStrictEqual(["crowded", "crowded", "crowded", "crowded"]);
  }, 60_000);

  it("leave nothing of a file whose sender stopped in the middle", () => {
    const said = inLink(`const { connect } = await import("node:net");
      await opened(box, "slow");
      const call = connect("/boxes/code/1/box.sock").on("error", () => {});
      call.write(JSON.stringify({ env: "slow", op: "put", path: "late", size: 5_000_000 }) + "\\nsome");
      const from = Date.now();
      while (await problem(sh("slow", "true")) === "busy") await new Promise((r) => setTimeout(r, 500));
      return { left: (await sh("slow", "ls -A")).stdout, soon: Date.now() - from < 65_000 };`);
    expect(said).toStrictEqual({ left: "", soon: true });
  }, 120_000);

  it("put a file where a link leads, and keep a program one", () => {
    const said = inLink(`await opened(box, "program");
      await sh("program", "mkdir real; echo old > real/run; chmod 755 real/run; ln -s real/run run");
      await box.put("program", "run", Buffer.from("echo new"));
      return (await sh("program", "readlink run; ./real/run; stat -c %a real/run")).stdout;`);
    expect(said).toBe("real/run\nnew\n755\n");
  }, 60_000);

  it("can be made again, as an update does, while the link is up", () => {
    inLink(`await opened(box, "old"); return "";`);
    must(compose(["up", "--detach", "--force-recreate", "code-1"]));
    const said = inLink(`await opened(box, "new");
      return (await sh("new", "echo here")).stdout;`);
    expect(said).toBe("here\n");
  }, 60_000);

  it("give the code no more than its own three folders to write in", () => {
    const said = inLink(`await opened(box, "disk");
      const wrote = await sh("disk", "{ find / -xdev -writable -not -path '/proc/*' -not -type l 2>/dev/null; for m in $(cut -d' ' -f5 /proc/self/mountinfo | sort -u); do [ -d $m ] && [ -w $m ] && echo $m; done; } | sort -u; grep -E 'CapEff|CapBnd|Groups' /proc/self/status");
      return wrote.stdout.trim().split("\\n");`);
    expect(said).toStrictEqual([
      "/dev/mqueue",
      "/dev/shm",
      "/tmp",
      "/work",
      "Groups:\t ",
      "CapEff:\t0000000000000000",
      "CapBnd:\t00000000000000e0",
    ]);
  }, 60_000);

  it("go on after the code takes all the memory, processes and disk", () => {
    const said = inLink(`await opened(box, "most");
      const memory = await sh("most", "python3 -c 'a=[]\\nwhile True: a.append(bytearray(50_000_000))'");
      const forks = await sh("most", "f(){ f | f & }; f; sleep 2", 4000);
      const disk = await sh("most", "head -c 2G /dev/zero > /work/full; stat -c %s /work/full; rm /work/full");
      const words = await sh("most", "yes a line of words | head -c 200M");
      return {
        after: (await sh("most", "echo here")).stdout,
        disk: Number(disk.stdout) <= 512 * 1024 * 1024,
        memory: [memory.code, memory.timedOut],
        said: [words.cut, words.stdout.length < 40_000],
        forks: typeof forks.code,
      };`);
    expect(said).toMatchObject({
      after: "here\n",
      disk: true,
      // Ended by the kernel, not by the clock.
      memory: [null, false],
      said: [true, true],
    });
  }, 180_000);

  it("come back empty, for one environment at a time", () => {
    const said = inLink(`await opened(box, "first");
      await sh("first", "for d in /work /tmp /dev/shm; do echo mine > $d/left; done; (setsid sleep 300 >/dev/null 2>&1 &)");
      const refused = {
        again: await problem(box.open("second", 1000)),
        stranger: await problem(box.run("second", { command: "cat /work/left", timeoutMs: 1000 })),
        reading: await problem(box.get("second", "left")),
      };
      await box.close("first");
      await opened(box, "second");
      return {
        ...refused,
        late: await problem(box.run("first", { command: "true", timeoutMs: 1000 })),
        left: (await sh("second", "ls -A /work /tmp /dev/shm; ps -e -o comm= | grep sleep; true")).stdout,
      };`);
    expect(said).toStrictEqual({
      again: "taken",
      late: "not-open",
      left: "/dev/shm:\n\n/tmp:\n\n/work:\n",
      reading: "not-open",
      stranger: "not-open",
    });
  }, 60_000);

  it("come back soon however often they are used", () => {
    const said = inLink(`const waits = [];
      for (let n = 0; n < 6; n += 1) {
        const from = Date.now();
        await opened(box, "quick");
        waits.push(Date.now() - from);
        await box.close("quick");
      }
      return Math.max(...waits);`);
    expect(said).toBeLessThan(13_000);
  }, 120_000);

  it("end by themselves when their time is over, and when nobody waits", () => {
    const said = inLink(`await opened(box, "short", 1500);
      await new Promise((r) => setTimeout(r, 2500));
      await opened(box, "next");
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 500);
      const from = Date.now();
      const stopped = await problem(box.run("next", { command: "sleep 60", signal: stop.signal, timeoutMs: 60_000 }));
      let after = "busy";
      while (after === "busy") after = await problem(sh("next", "true"));
      return { stopped, after, soon: Date.now() - from < 5000 };`);
    expect(said).toStrictEqual({ after: "none", soon: true, stopped: 20 });
  }, 60_000);

  it("take one command at a time", () => {
    const said = inLink(`await opened(box, "one");
      const slow = sh("one", "sleep 1; echo done");
      await new Promise((r) => setTimeout(r, 300));
      const second = await problem(sh("one", "true"));
      return { first: (await slow).stdout, second };`);
    expect(said).toStrictEqual({ first: "done\n", second: "busy" });
  }, 60_000);

  it("give back only files the code itself could read", () => {
    const said = inLink(`await opened(box, "files");
      await sh("files", "ln -s /etc/shadow shadow; ln -s /link/box.sock door; mkfifo pipe; mkdir folder; ln -s /proc/1/environ first; head -c 5000 /dev/zero > big; : > empty");
      const got = {};
      for (const name of ["shadow", "door", "pipe", "folder", "first", "missing", "../etc/shadow"]) got[name] = await problem(box.get("files", name));
      const bytes = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 256));
      await box.put("files", "in/some file.bin", bytes);
      return {
        big: await problem(box.get("files", "big", 4999)),
        empty: (await box.get("files", "empty")).length,
        got: [...new Set(Object.values(got))],
        outside: await problem(box.put("files", "/etc/passwd", Buffer.alloc(5_000_000))),
        pipe: await problem(box.put("files", "pipe", Buffer.from("x"))),
        full: await problem((async () => {
          await sh("files", "head -c 2G /dev/zero > filler; true");
          await box.put("files", "more", Buffer.alloc(5_000_000));
        })()),
        after: await problem(sh("files", "rm filler")),
        same: bytes.equals(await box.get("files", "in/some file.bin")),
      };`);
    expect(said).toStrictEqual({
      big: "too-big",
      empty: 0,
      full: "no-room",
      got: ["missing"],
      after: "none",
      outside: "missing",
      pipe: "missing",
      same: true,
    });
  }, 60_000);

  it("aren't used for a command that was already stopped", () => {
    const said = inLink(`await opened(box, "stopped");
      const wrong = await problem(box.run("stopped", { command: "echo x > ran", signal: AbortSignal.abort(), timeoutMs: 5000 }));
      return { ran: await problem(box.get("stopped", "ran")), wrong };`);
    expect(said).toStrictEqual({ ran: "missing", wrong: 20 });
  }, 60_000);

  it("can't be taken for one another", () => {
    // As the box's own program would, were it taken over.
    must(
      compose(
        "exec -T code-1 ln -sf /boxes/code/2/box.sock /link/box.sock".split(" ")
      )
    );
    const said = inLink(`return await problem(box.open("mistaken", 1000));`);
    must(compose(["restart", "code-1"]));
    expect(said).toBe("broken");
  }, 60_000);

  it("work on a large sheet and convert it", () => {
    const script = `
import pandas as pd
rows = 300_000
pd.DataFrame({"store": [f"store {i % 7}" for i in range(rows)], "sold": range(rows)}).to_csv("sales.csv", index=False)
by = pd.read_csv("sales.csv").groupby("store", as_index=False)["sold"].sum()
by.to_excel("by-store.xlsx", index=False)
print(int(by["sold"].sum()))`;
    const said = inLink(`await opened(box, "sheet");
      await box.put("sheet", "work.py", Buffer.from(${JSON.stringify(script)}));
      const sum = await sh("sheet", "python3 work.py", 90_000);
      const pdf = await sh("sheet", "soffice --headless --convert-to pdf by-store.xlsx && pdftotext by-store.pdf - | head -3", 90_000);
      const file = await box.get("sheet", "by-store.xlsx");
      return { sum: sum.stdout + sum.stderr, pdf: pdf.stdout + pdf.stderr, zip: file.subarray(0, 2).toString() };`);
    const pdf: unknown = expect.stringMatching(/store/u);
    expect(said).toStrictEqual({
      pdf,
      sum: "44999850000\n",
      zip: "PK",
    });
  }, 240_000);

  it("do what a server asks through the link", async () => {
    const key = `popos-runner-${"a".repeat(43)}`;
    const runners = new Runners();
    const runnerOf = async (tried: string): Promise<string | undefined> =>
      await Promise.resolve(tried === key ? "runner" : undefined);
    const server = createServer((req, res) => {
      const at = new URL(req.url ?? "/", "http://x");
      void answerRunner({ runnerOf, runners }, req, res, at);
    });
    server.listen(0, "0.0.0.0");
    await once(server, "listening");
    const at = server.address();
    const port = typeof at === "object" ? at?.port : undefined;
    const env = {
      POPOS_RUNNER_KEY: key,
      POPOS_SERVER_URL: `http://host.docker.internal:${port}`,
    };
    // Docker on Linux has no such name until it is given one.
    const named =
      process.platform === "linux"
        ? ["--file", "test/fixtures/runner-host.yaml"]
        : [];
    try {
      must(compose([...named, "up", "--detach", "link"], { env }));
      const line = runners.line("runner");
      await vi.waitFor(
        () => {
          expect(line.boxes.map((box) => box.standing)).toStrictEqual([
            "closed",
            "closed",
          ]);
        },
        { interval: 200, timeout: 60_000 }
      );
      const o = { ms: 60_000 };
      await line.ask({ env: "one", lifeMs: 60_000, op: "open" }, "code", o);
      const data = Buffer.from("store,sold\na,1\nb,41\n");
      const size = data.length;
      // Where a message's file goes, and a script as the agent is told to write it.
      const [sheet = ""] = pathsFor(["Vendas de março (1).csv"]);
      const put = { env: "one", op: "put", path: sheet, size } as const;
      await line.ask(put, "code", { ...o, data });
      const command = `python3 - <<'EOF'
import pandas as pd
d = pd.read_csv("${sheet}")
d.to_excel("out.xlsx")
print(d["sold"].sum())
EOF`;
      const { output } = RUN_LIMITS;
      const { ran } = await line.ask(
        { command, env: "one", op: "run", output, timeoutMs: 30_000 },
        "code",
        o
      );
      expect(ran).toMatchObject({ code: 0, stderr: "", stdout: "42\n" });
      const { file } = await line.ask(
        { env: "one", most: 1_000_000, op: "get", path: "out.xlsx" },
        "code",
        o
      );
      expect(Buffer.from(file ?? []).subarray(0, 2)).toStrictEqual(
        Buffer.from("PK")
      );
      // Both boxes at once, with the largest file each can take: the link has
      // little memory.
      await line.ask({ env: "two", lifeMs: 60_000, op: "open" }, "code", o);
      const large = Buffer.alloc(BOX_LIMITS.file, "popos");
      for (let n = 0; n < 3; n += 1) {
        // oxlint-disable-next-line no-await-in-loop -- one round after the other
        const back = await Promise.all(
          ["one", "two"].map(async (name) => {
            const to = { env: name, op: "put", path: "large" } as const;
            const sent = { ...to, size: large.length };
            await line.ask(sent, "code", { ...o, data: large });
            return await line.ask(
              { env: name, most: large.length, op: "get", path: "large" },
              "code",
              o
            );
          })
        );
        expect(
          back.map((done) => large.equals(done.file ?? new Uint8Array()))
        ).toStrictEqual([true, true]);
      }
      line.close("one");
      line.close("two");
      const logs = must(docker(["logs", `${PROJECT}-link-1`]));
      expect(
        logs.split("\n").toSorted((a, b) => a.localeCompare(b))
      ).toStrictEqual([
        "code 1: closed",
        "code 2: closed",
        "Connected to the server",
      ]);
    } finally {
      compose(["rm", "--force", "--stop", "link"]);
      runners.stop();
      server.closeAllConnections();
      server.close();
    }
  }, 180_000);
});
