// ops/calls-host.ts without Docker: what it accepts, what it writes, when it
// refuses, and that it never says a secret. A made-up Docker stands in. The real
// thing is test/calls-host-docker.test.ts.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, test } from "vitest";

import { checkAgentsUrl, poposListens, tryKeys } from "../ops/calls-agents";
import type { ProviderKeys } from "../ops/calls-agents";
import {
  callsHost,
  checkAddresses,
  filesOf,
  parseOptions,
  portsIn,
  projectOf,
  tryOut,
} from "../ops/calls-host";
import type { Deps, Reach } from "../ops/calls-host";
import { isSlug, parseEnv, setEnv } from "../ops/installation";
import { UsageError } from "../ops/new-client";
import { voiceConfig } from "../src/server/voice-config";
import { FakeVoiceService, VOICE_TOKEN } from "./helpers/fake-voice-service";
import { LIVEKIT_IMAGE } from "./helpers/livekit-api";

const COMPOSE = readFileSync(
  path.join(import.meta.dirname, "..", "deploy", "calls.yaml"),
  "utf-8"
);
const TURN = readFileSync(
  path.join(import.meta.dirname, "..", "deploy", "calls-turn.yaml"),
  "utf-8"
);
const AGENTS = readFileSync(
  path.join(import.meta.dirname, "..", "deploy", "calls-agents.yaml"),
  "utf-8"
);
const PRIVATE = "100.64.0.9";
const PUBLIC = "203.0.113.7";
const FIRST = [
  "acme",
  "--private-ip",
  PRIVATE,
  "--public-ip",
  PUBLIC,
  "--voice-image",
  "agentes-voice:one",
];

describe("what calls-host accepts", () => {
  it("reads the command line, and says how to use it when it is wrong", () => {
    expect(parseOptions([...FIRST, "--dry-run"])).toMatchObject({
      dryRun: true,
      privateIp: PRIVATE,
      publicIp: PUBLIC,
      slug: "acme",
      voiceImage: "agentes-voice:one",
    });
    expect(() => parseOptions(["../acme"])).toThrow(/slug/u);
  });

  it.each([
    [],
    ["a", "b"],
    ["acme", "--force"],
    ["acme", "--voice-image", "--privileged"],
  ])("says how to use it when given %j %j %j", (...argv) => {
    expect(() => parseOptions(argv)).toThrow(UsageError);
  });

  it.each([PUBLIC, "0.0.0.0", "172.32.0.1", "::1", "", "localhost"])(
    "never publishes LiveKit's commands on %j",
    (address) => {
      expect(() => {
        checkAddresses(address, PUBLIC, [address]);
      }).toThrow(/private network/u);
    }
  );

  it("asks for a private address that this host has, and a public one browsers can use", () => {
    expect(() => {
      checkAddresses(PRIVATE, PUBLIC, [PRIVATE]);
    }).not.toThrow();
    expect(() => {
      checkAddresses(PRIVATE, PUBLIC, ["10.0.0.2"]);
    }).toThrow(/doesn't have the address/u);
    for (const address of [
      "0.0.0.0",
      "0.0.0.1",
      "169.254.169.254",
      "224.0.0.1",
      "255.255.255.255",
      "calls.example.com",
      "2001:db8::1",
    ]) {
      expect(() => {
        checkAddresses(PRIVATE, address, [PRIVATE]);
      }).toThrow(/--public-ip/u);
    }
  });

  it.each(["10.0.0.2", "172.16.4.1", "192.168.1.9"])(
    "takes %s, which a cloud may open to the internet, only on somebody's word",
    (address) => {
      const check = (firewalled?: string) => () => {
        checkAddresses(address, PUBLIC, [address], firewalled);
      };
      expect(check()).toThrow(/--behind-cloud-firewall/u);
      expect(check("10.0.0.3")).toThrow(/--behind-cloud-firewall/u);
      expect(check(address)).not.toThrow();
    }
  );

  it.each([
    ["POPOS_CALLS_SIGNAL_PORT", "0.0.0.0:7880"],
    ["POPOS_CALLS_SIGNAL_PORT", "7881"],
    ["POPOS_CALLS_VOICE_PORT", "7882"],
    ["POPOS_CALLS_TCP_PORT", "07771"],
    ["POPOS_CALLS_UDP_PORT", "70000"],
  ])(
    "takes four different ports, none with an address: not %s=%s",
    (name, port) => {
      expect(portsIn({})).toMatchObject({ POPOS_CALLS_SIGNAL_PORT: "7880" });
      expect(() => portsIn({ [name]: port })).toThrow(/ports? /u);
    }
  );

  it("names its containers as no installation can", () => {
    expect(isSlug(projectOf("acme").replace("popos-", ""))).toBeFalsy();
    expect(COMPOSE).toContain(`name: ${projectOf("${POPOS_CALLS_SLUG")}`);
  });
});

test("runs the LiveKit the proof runs, by its content", () => {
  expect(COMPOSE).toMatch(
    new RegExp(`image: ${LIVEKIT_IMAGE}@sha256:[0-9a-f]{64}\n`, "u")
  );
});

test("believes who a connection says it is from only inside this host", () => {
  const trusted = /proxy_protocol_trusted_cidrs: \[(?<all>[^\]]+)\]/u
    .exec(COMPOSE)
    ?.groups?.all?.split(", ");
  expect(trusted).toStrictEqual([
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
  ]);
  // Traefik, which the internet reaches, believes nobody.
  expect(TURN).not.toMatch(/trustedips|insecure/iu);
});

// What test/calls-turn-docker.test.ts sees working, or only now and then not.
test("keeps the network of port 443 out of LiveKit's media, and one address to 300 connections", () => {
  const name = /endpoint\.ifname: (?<name>\S+)/u.exec(TURN)?.groups?.name;
  expect(name).toBe("turn0");
  expect(COMPOSE).toContain(`excludes: [${name}]`);
  expect(TURN).toMatch(/middlewares: \[perAddress\]/u);
  expect(TURN).toMatch(/inFlightConn:\s+amount: 300\n/u);
  // Traefik's own networks, beside LiveKit's two.
  expect(TURN.match(/^ {4}networks: .*$/gmu)).toStrictEqual([
    "    networks: [turn]",
  ]);
});

test("opens no port for the agents' program, and takes no setting from the shell", () => {
  expect(AGENTS).not.toMatch(/^\s+ports:/mu);
  // Docker is given none of the shell's POPOS_ names (ops/new-client.ts), and a
  // key of another program there would win over the file.
  const names = [...AGENTS.matchAll(/\$\{(?<name>\w+)/gu)].map(
    (found) => found.groups?.name
  );
  expect(names.length).toBeGreaterThan(5);
  expect(
    names.filter((name) => name?.startsWith("POPOS_CALLS_") !== true)
  ).toStrictEqual([]);
});

const failing = async (): Promise<void> => {
  await Promise.resolve();
  throw new Error("Making a room got 500, not 204");
};

// The command is for Linux and macOS.
describe.skipIf(process.platform === "win32")("calls-host on a host", () => {
  let root = "";
  let said: string[] = [];
  let calls: string[][] = [];
  let images: Map<string, string>;
  let containers: string[] = [];
  // As Compose writes it down.
  let madeWith = "";
  let tried: Reach[] = [];
  let answers: (() => Promise<void>) | undefined;
  // Port 443: what its name leads to, whether it answers, and whether this host
  // reaches its own public address.
  let leadsTo: string[] = [];
  let door: (() => Promise<void>) | undefined;
  let cutOff = false;
  // Whether a program answers on 443, whether it is this one, and whether the
  // names were asked for.
  let busy = false;
  let own = false;
  let lost = false;
  let dnsDown = false;
  let asked = 0;
  // Agents: the keys tried, whether they are good, and whether PopOS answers.
  let keys: ProviderKeys[] = [];
  let refusal: string | undefined;
  let listening = false;

  const deps: Deps = {
    addresses: () => [PRIVATE, "10.0.0.2", "10.0.0.3"],
    docker: async (args) => {
      calls.push(args);
      await Promise.resolve();
      const [what, which] = args;
      if (what === "version") {
        return "29.0.0 29.0.0";
      }
      if (what === "compose" && which === "version") {
        return "5.0.0";
      }
      if (what === "ps" && args.includes("publish=443")) {
        return own ? "popos-calls_acme-turn-1" : "";
      }
      if (what === "ps") {
        return containers.map((name) => `${name}\t${madeWith}`).join("\n");
      }
      if (what === "pull") {
        images.set(args.at(-1) ?? "", `sha256:${"c".repeat(64)}`);
        return "";
      }
      if (what === "image") {
        const id = images.get(args.at(-1) ?? "");
        if (id === undefined) {
          throw new Error("No such image");
        }
        return id;
      }
      if (what === "exec") {
        if (cutOff) {
          throw new Error("docker exec failed");
        }
        return "";
      }
      if (what === "stop") {
        return "";
      }
      if (lost && args.at(-1) === "turn") {
        throw new Error("address already in use");
      }
      containers = ["popos-calls_acme-livekit-1", "popos-calls_acme-voice-1"];
      madeWith = args.filter((_, i) => args[i - 1] === "--env-file").join(",");
      return "";
    },
    certificateMs: 0,
    listens: async () => await Promise.resolve(listening),
    names: async () => {
      asked += 1;
      if (dnsDown) {
        throw new Error("DNS didn't answer (ETIMEOUT)");
      }
      return await Promise.resolve({ v4: leadsTo, v6: [] });
    },
    say: (line) => {
      said.push(line);
    },
    startMs: 0,
    taken: async () => await Promise.resolve(busy),
    tryKeys: async (given) => {
      keys.push(given);
      await Promise.resolve();
      if (refusal !== undefined) {
        throw new Error(refusal);
      }
    },
    tryTurn: async () => {
      await door?.();
    },
    tryOut: async (reach) => {
      tried.push(reach);
      await answers?.();
    },
  };
  const run = async (...argv: string[]): Promise<void> => {
    await callsHost(parseOptions([...argv, "--root", root]), deps);
  };
  const files = () => filesOf(root, "acme");
  const secrets = () => parseEnv(readFileSync(files().secrets, "utf-8"));
  const settings = () => parseEnv(readFileSync(files().settings, "utf-8"));
  // But for port 443 and the agents, which start after the rest.
  const started = () =>
    calls.filter((args) => args.includes("up") && args.at(-1) === "voice");
  const pulled = () => calls.filter(([what]) => what === "pull");

  beforeEach(() => {
    root = path.join(mkdtempSync(path.join(tmpdir(), "calls-host-")), "calls");
    said = [];
    calls = [];
    containers = [];
    tried = [];
    answers = undefined;
    leadsTo = [PUBLIC];
    door = undefined;
    busy = false;
    own = false;
    lost = false;
    dnsDown = false;
    asked = 0;
    cutOff = false;
    keys = [];
    refusal = undefined;
    listening = false;
    images = new Map([
      ["agentes-voice:one", `sha256:${"a".repeat(64)}`],
      ["agentes-voice:two", `sha256:${"b".repeat(64)}`],
      [`sha256:${"a".repeat(64)}`, `sha256:${"a".repeat(64)}`],
      [`sha256:${"b".repeat(64)}`, `sha256:${"b".repeat(64)}`],
    ]);
  });

  afterEach(() => {
    rmSync(path.dirname(root), { force: true, recursive: true });
  });

  it("checks everything and writes nothing on a dry run", async () => {
    await run(...FIRST, "--dry-run");
    expect(said.at(-1)).toContain("Nothing was written or started");
    expect(said.join("\n")).toContain(
      `private     ${PRIVATE}, ports 7880 (LiveKit's signalling and commands) and 7890`
    );
    expect(existsSync(root)).toBeFalsy();
    expect(started()).toStrictEqual([]);
  });

  it("makes the secrets once, keeps them private and hands PopOS a file it accepts", async () => {
    await run(...FIRST);
    const before = secrets();
    const { popos, secrets: hidden, settings: open } = files();
    expect(
      [popos, hidden, open].map((file) => statSync(file).mode % 0o1000)
    ).toStrictEqual([0o600, 0o600, 0o600]);
    expect(statSync(files().dir).mode % 0o1000).toBe(0o700);
    expect(settings()).toMatchObject({
      POPOS_CALLS_PRIVATE_IP: PRIVATE,
      POPOS_CALLS_PUBLIC_IP: PUBLIC,
      POPOS_CALLS_VOICE_IMAGE: `sha256:${"a".repeat(64)}`,
    });
    const given = voiceConfig(parseEnv(readFileSync(files().popos, "utf-8")));
    expect(given).toStrictEqual({
      livekit: new URL(`http://${PRIVATE}:7880`),
      service: new URL(`http://${PRIVATE}:7890`),
      token: before.POPOS_CALLS_VOICE_TOKEN,
    });
    expect(tried).toStrictEqual([
      {
        livekit: `http://${PRIVATE}:7880`,
        token: before.POPOS_CALLS_VOICE_TOKEN,
        voice: `http://${PRIVATE}:7890`,
      },
    ]);

    await run("acme");
    expect(secrets()).toStrictEqual(before);
    expect(new Set(Object.values(before)).size).toBe(3);
    const everything = JSON.stringify([said, calls]);
    for (const secret of Object.values(before)) {
      expect(everything).not.toContain(secret);
    }
    // Nor beside the settings that hold none.
    expect(readFileSync(files().settings, "utf-8")).not.toContain(
      before.POPOS_CALLS_LIVEKIT_SECRET
    );
  });

  it("keeps the operator's ports and limits, and moves to another image or address when told", async () => {
    await run(...FIRST);
    writeFileSync(
      files().settings,
      setEnv(readFileSync(files().settings, "utf-8"), {
        POPOS_CALLS_LIVEKIT_CPUS: "3",
        POPOS_CALLS_LIVEKIT_MEMORY: "8g",
        POPOS_CALLS_SIGNAL_PORT: "17880",
      })
    );
    await run("acme", "--voice-image", "agentes-voice:two");
    expect(settings()).toMatchObject({
      POPOS_CALLS_LIVEKIT_CPUS: "3",
      POPOS_CALLS_LIVEKIT_MEMORY: "8g",
      POPOS_CALLS_SIGNAL_PORT: "17880",
      POPOS_CALLS_VOICE_IMAGE: `sha256:${"b".repeat(64)}`,
    });
    expect(tried.at(-1)?.livekit).toBe(`http://${PRIVATE}:17880`);
  });

  it("takes an image that is not here only by its content", async () => {
    await expect(
      run(...FIRST.slice(0, -1), "registry.example/voice:latest")
    ).rejects.toThrow(/is not on this host/u);
    expect(existsSync(files().dir)).toBeFalsy();
    const pinned = `registry.example/voice@sha256:${"c".repeat(64)}`;
    await run(...FIRST.slice(0, -1), pinned, "--dry-run");
    expect(said).toContain(`  voice       ${pinned}, still to be fetched`);
    expect(pulled()).toStrictEqual([]);
    await run(...FIRST.slice(0, -1), pinned);
    expect(pulled()).toHaveLength(1);
    expect(settings().POPOS_CALLS_VOICE_IMAGE).toBe(`sha256:${"c".repeat(64)}`);
  });

  it("asks for what the first run needs", async () => {
    await expect(run("acme", "--private-ip", PRIVATE)).rejects.toThrow(
      UsageError
    );
  });

  it("makes no new secrets for containers that run with others", async () => {
    await run(...FIRST);
    rmSync(files().secrets);
    await expect(run("acme")).rejects.toThrow(/secrets\.env is missing/u);
    expect(existsSync(files().secrets)).toBeFalsy();
    containers = [];
    await run("acme");
    expect(existsSync(files().secrets)).toBeTruthy();
  });

  it("leaves alone the containers made with another folder's files", async () => {
    await run(...FIRST);
    const before = started().length;
    const other = path.join(path.dirname(root), "other");
    const elsewhere = parseOptions([...FIRST, "--root", other]);
    await expect(callsHost(elsewhere, deps)).rejects.toThrow(
      /secrets\.env is missing/u
    );
    const { dir, secrets: theirs } = filesOf(other, "acme");
    mkdirSync(dir, { recursive: true });
    writeFileSync(theirs, readFileSync(files().secrets, "utf-8"));
    await expect(callsHost(elsewhere, deps)).rejects.toThrow(
      /made with the files of another folder/u
    );
    expect(started()).toHaveLength(before);
  });

  it.each([
    ["secrets", "POPOS_CALLS_PRIVATE_IP='0.0.0.0'"],
    ["secrets", "POPOS_CALLS_SIGNAL_PORT='7999'"],
    ["settings", "COMPOSE_PROJECT_NAME='another'"],
    ["settings", "POPOS_CALLS_VOICE_TOKEN='hunter2'"],
  ] as const)(
    "refuses a name out of its place in %s.env: %s",
    async (which, line) => {
      await run(...FIRST);
      const before = started().length;
      const file = files()[which];
      writeFileSync(file, `${readFileSync(file, "utf-8")}${line}\n`);
      const error = await run("acme").catch(String);
      expect(error).toContain(`can't have ${line.split("=")[0]}`);
      expect(error).not.toContain("hunter2");
      expect(started()).toHaveLength(before);
    }
  );

  it("takes a cloud's own address once somebody answers for it, and warns each time", async () => {
    const warning = /^ {2}WARNING .*only the cloud's firewall/u;
    const warned = () => said.filter((line) => warning.test(line)).length;
    const cloud = ["acme", "--private-ip", "10.0.0.2", ...FIRST.slice(3)];
    await expect(run(...cloud)).rejects.toThrow(/--behind-cloud-firewall/u);
    expect(existsSync(files().dir)).toBeFalsy();
    await run(...cloud, "--behind-cloud-firewall");
    await run("acme");
    expect(warned()).toBe(2);
    // Their word was about that address.
    await expect(run("acme", "--private-ip", "10.0.0.3")).rejects.toThrow(
      /--behind-cloud-firewall/u
    );
    await run("acme", "--private-ip", PRIVATE);
    expect(warned()).toBe(2);
    expect(started()).toHaveLength(3);
  });

  it("says how to go back to the last voice service that worked", async () => {
    await run(...FIRST);
    const back = `npm run calls-host -- acme --voice-image sha256:${"a".repeat(64)}`;
    const here = `${back} --root '${realpathSync(root)}'`;
    answers = failing;
    await expect(run("acme")).rejects.not.toThrow(back);
    await expect(
      run("acme", "--voice-image", "agentes-voice:two")
    ).rejects.toThrow(back);
    // Still that one, however many times the new one fails.
    await expect(run("acme")).rejects.toThrow(here);
    answers = undefined;
    await run(...(back.split(" -- ")[1]?.split(" ") ?? []));
    expect(settings()).toMatchObject({
      POPOS_CALLS_VOICE_IMAGE: `sha256:${"a".repeat(64)}`,
      POPOS_CALLS_VOICE_IMAGE_WORKED: `sha256:${"a".repeat(64)}`,
    });
  });

  const NAMED = [...FIRST, "--turn-domain", "turn.example.com"];
  const turned = () =>
    started().map((args) => args.join(" ").includes("calls-turn.yaml"));

  it("opens port 443 only for whoever gives it a name, and closes it again", async () => {
    await run(...FIRST);
    expect(settings()).toMatchObject({
      POPOS_CALLS_TURN_DENY: "",
      POPOS_CALLS_TURN_DOMAIN: "",
    });
    await run(...NAMED);
    expect(settings().POPOS_CALLS_TURN_DOMAIN).toBe("turn.example.com");
    expect(settings().POPOS_CALLS_TURN_DENY?.split(",")).toHaveLength(32);
    // It is remembered.
    await run("acme");
    await run("acme", "--turn-domain", "none");
    await run("acme");
    expect(turned()).toStrictEqual([false, true, true, false, false]);
    expect(
      started().every((args) => args.includes("--remove-orphans"))
    ).toBeTruthy();
  });

  it("starts nothing for a name that leads elsewhere", async () => {
    leadsTo = ["198.51.100.1"];
    await expect(run(...NAMED)).rejects.toThrow(`A turn.example.com ${PUBLIC}`);
    expect(existsSync(files().dir)).toBeFalsy();
  });

  it("starts nothing for a name that isn't one", async () => {
    await expect(run(...FIRST, "--turn-domain", "Turn")).rejects.toThrow(
      /must be a host name/u
    );
    expect(calls).toStrictEqual([]);
  });

  it("starts port 443 after the calls, which don't need it", async () => {
    await run(...NAMED);
    const ups = calls
      .filter((args) => args.includes("up"))
      .map((args) => args.slice(args.indexOf("--remove-orphans") + 1));
    expect(ups).toStrictEqual([["livekit", "voice"], ["turn"]]);
  });

  it("asks for the name again when port 443 isn't up, and only warns of a DNS that is down", async () => {
    await run(...NAMED);
    dnsDown = true;
    await run("acme");
    expect(asked).toBe(2);
    expect(said.join("\n")).toMatch(/WARNING: DNS didn't answer/u);
    // Whoever gives it a new name has to wait for the DNS.
    await expect(
      run("acme", "--turn-domain", "other.example.com")
    ).rejects.toThrow(/DNS didn't answer/u);
    dnsDown = false;
    leadsTo = ["198.51.100.1"];
    const before = started().length;
    await expect(run("acme")).rejects.toThrow(
      /leads to 198\.51\.100\.1[^]+--turn-domain none, which ends the calls/u
    );
    expect(started()).toHaveLength(before);
  });

  it("while port 443 is up, asks for the name only when it or the address changes", async () => {
    await run(...NAMED);
    own = true;
    leadsTo = [];
    // With a DNS that is down, the voice service still changes.
    await run("acme", "--voice-image", "agentes-voice:two");
    expect(asked).toBe(1);
    const other = ["--turn-domain", "other.example.com"];
    await expect(run("acme", ...other)).rejects.toThrow(/leads to nothing/u);
    const moved = ["--public-ip", "198.51.100.1"];
    await expect(run("acme", ...moved)).rejects.toThrow(/leads to nothing/u);
  });

  it("touches nothing while another program has port 443", async () => {
    await run(...FIRST);
    busy = true;
    const named = ["acme", "--turn-domain", "turn.example.com"];
    await expect(run(...named)).rejects.toThrow(
      /Another program[^]+--turn-domain none, which ends the calls/u
    );
    expect(started()).toHaveLength(1);
    expect(existsSync(files().popos)).toBeTruthy();
    expect(settings().POPOS_CALLS_TURN_DOMAIN).toBe("");
    // The one that has it is its own.
    own = true;
    await run(...named);
    expect(said.at(-1)).toContain("Port 443 answers");
  });

  it("gives PopOS the calls even when port 443 is lost at the last moment", async () => {
    lost = true;
    await expect(run(...NAMED)).rejects.toThrow(
      /not through port 443: address already in use/u
    );
    expect(existsSync(files().popos)).toBeTruthy();
  });

  it("doesn't take 443 for a port of the calls as well", async () => {
    await run(...FIRST);
    const text = readFileSync(files().settings, "utf-8");
    writeFileSync(
      files().settings,
      setEnv(text, { POPOS_CALLS_TCP_PORT: "443" })
    );
    await expect(
      run("acme", "--turn-domain", "turn.example.com")
    ).rejects.toThrow(/needs port 443 for itself/u);
    expect(started()).toHaveLength(1);
  });

  it.each(["10.0.0.5", "100.64.0.9", "192.168.1.5"])(
    "starts nothing on port 443 for the private address %s",
    async (address) => {
      leadsTo = [address];
      const argv = [...NAMED, "--public-ip", address];
      await expect(run(...argv)).rejects.toThrow(/of a private network/u);
      expect(existsSync(files().dir)).toBeFalsy();
      // The calls themselves still take it.
      await run(...argv, "--turn-domain", "none");
      // Nor for one that had an address of the internet before.
      await expect(run("acme", ...NAMED.slice(-2))).rejects.toThrow(
        /of a private network/u
      );
      expect(turned()).toStrictEqual([false]);
    }
  );

  it("gives PopOS the calls that work even when port 443 doesn't, and says it doesn't", async () => {
    door = async () => {
      await Promise.resolve();
      throw new Error("self-signed certificate");
    };
    await expect(run(...NAMED)).rejects.toThrow(
      /not through port 443: self-signed certificate\. Is 443\/tcp open/u
    );
    await expect(run("acme")).rejects.toThrow(
      `npm run calls-host -- acme --turn-domain none --root '${realpathSync(root)}'`
    );
    expect(existsSync(files().popos)).toBeTruthy();
    // So that the next run asks for a certificate again.
    expect(calls).toContainEqual(["stop", "popos-calls_acme-turn-1"]);
    door = undefined;
    cutOff = true;
    await expect(run("acme")).rejects.toThrow(
      /doesn't reach its own public address[^]+--turn-domain none/u
    );
    cutOff = false;
    await run("acme");
    expect(said.at(-1)).toContain("Port 443 answers as turn.example.com");
  });

  const KEYS = { deepgram: "d".repeat(40), elevenlabs: `sk_${"e".repeat(48)}` };
  const POPOS = "https://popos.example.com";
  const SPOKEN = [...FIRST, "--agents", POPOS];
  const giveKeys = (text: string): void => {
    mkdirSync(files().dir, { recursive: true });
    writeFileSync(files().agents, text);
  };
  const GOOD = `POPOS_CALLS_DEEPGRAM_KEY=${KEYS.deepgram}\nPOPOS_CALLS_ELEVENLABS_KEY=${KEYS.elevenlabs}\n`;
  const forPopos = () =>
    voiceConfig(parseEnv(readFileSync(files().popos, "utf-8")));
  const spoken = () =>
    started().map((args) => args.join(" ").includes("calls-agents.yaml"));

  it("gives agents a voice only when asked, and takes it back", async () => {
    giveKeys(GOOD);
    await run(...FIRST);
    expect(forPopos()?.bridge).toBeUndefined();
    await run("acme", "--agents", POPOS);
    expect(said.at(-1)).toContain("doesn't take its token");
    const bridge = forPopos()?.bridge;
    expect(bridge).toMatch(/^[0-9a-f]{64}$/u);
    expect(settings()).toMatchObject({
      POPOS_CALLS_AGENTS_LANGUAGE: "",
      POPOS_CALLS_AGENTS_URL: POPOS,
    });
    expect(statSync(files().bridge).mode % 0o1000).toBe(0o600);
    expect(calls.at(-1)?.at(-1)).toBe("agents");
    // It is remembered, with the same token.
    listening = true;
    await run("acme");
    expect(said.at(-1)).toContain("PopOS answers their program");
    expect(forPopos()?.bridge).toBe(bridge);
    expect(keys).toStrictEqual([KEYS, KEYS]);
    const everything = JSON.stringify([said, calls]);
    for (const secret of [bridge, KEYS.deepgram, KEYS.elevenlabs]) {
      expect(everything).not.toContain(secret);
    }
    await run("acme", "--agents", "none");
    await run("acme");
    expect(spoken()).toStrictEqual([false, true, true, false, false]);
    expect(forPopos()?.bridge).toBeUndefined();
  });

  it.each([
    ["no file of keys", undefined, /it isn't there/u],
    [
      "one key missing",
      GOOD.split("\n")[0],
      /ELEVENLABS_KEY in .*isn't there/u,
    ],
    ["what is no key", GOOD.replace("d".repeat(40), "hunter2"), /not a key/u],
    [
      "a name out of its place",
      `${GOOD}POPOS_CALLS_SLUG=beta\n`,
      /can't have/u,
    ],
  ])("starts nothing for agents with %s", async (_what, text, why) => {
    if (text !== undefined) {
      giveKeys(text);
    }
    const error = await run(...SPOKEN).catch(String);
    expect(error).toMatch(why);
    expect(error).not.toContain("hunter2");
    expect(started()).toStrictEqual([]);
    expect(existsSync(files().secrets)).toBeFalsy();
  });

  it("gives PopOS the calls when agents get no voice, and says why", async () => {
    giveKeys(GOOD);
    refusal = "Deepgram answered 401 to its key";
    await expect(run(...SPOKEN)).rejects.toThrow(
      /The calls work, but agents have no voice in them: Deepgram answered 401/u
    );
    // PopOS would offer calls that nobody answers.
    expect(forPopos()?.service.href).toBe(`http://${PRIVATE}:7890/`);
    expect(forPopos()?.bridge).toBeUndefined();
    expect(calls.some((args) => args.at(-1) === "agents")).toBeFalsy();
  });

  it("gives agents a voice even when port 443 fails, and says all that failed", async () => {
    giveKeys(GOOD);
    lost = true;
    const both = [...NAMED, "--agents", POPOS];
    await expect(run(...both)).rejects.toThrow(
      /^The calls work, but not through port 443: address already in use/u
    );
    expect(calls.some((args) => args.at(-1) === "agents")).toBeTruthy();
    expect(forPopos()?.bridge).toMatch(/^[0-9a-f]{64}$/u);
    refusal = "Deepgram answered 401 to its key";
    await expect(run("acme")).rejects.toThrow(
      /no voice in them: Deepgram answered 401[^]+\n[^]+not through port 443: address already in use/u
    );
    expect(forPopos()?.bridge).toBeUndefined();
    // Nor does what agents lack keep port 443 from being tried.
    lost = false;
    await expect(run("acme")).rejects.toThrow(/Deepgram answered 401/u);
    expect(said.at(-1)).toContain("Port 443 answers as turn.example.com");
  });

  it("clears what a run that was killed left half written", async () => {
    await run(...FIRST);
    const { dir } = files();
    const halves = ["secrets", "settings", "popos"].map((name) =>
      path.join(dir, `.${name}.env.0123456789ab`)
    );
    for (const half of halves) {
      writeFileSync(half, "POPOS_CALLS_VOICE_TOKEN='half");
    }
    await run("acme");
    expect(halves.filter((half) => existsSync(half))).toStrictEqual([]);
  });

  it("lets one run at a time change a folder", async () => {
    let second: unknown;
    answers = async () => {
      answers = undefined;
      second = await run("acme").catch(String);
    };
    await run(...FIRST);
    expect(second).toMatch(/Another command is working/u);
    expect(started()).toHaveLength(1);
  });

  it.each([
    ["answer", undefined],
    ["don't", failing],
  ])(
    "hands PopOS nothing when a run of another folder took the containers over, and they %s",
    async (_name, then) => {
      answers = async () => {
        madeWith = "/elsewhere/acme/settings.env,/elsewhere/acme/secrets.env";
        await then?.();
      };
      await expect(run(...FIRST)).rejects.toThrow(
        /made with the files of another folder/u
      );
      expect(existsSync(files().popos)).toBeFalsy();
    }
  );

  it("refuses secrets that were edited, without repeating them", async () => {
    await run(...FIRST);
    writeFileSync(files().secrets, "POPOS_CALLS_VOICE_TOKEN=hunter2hunter2\n");
    const before = started().length;
    const error = await run("acme").catch(String);
    expect(error).toMatch(/damaged or was edited/u);
    expect(error).not.toContain("hunter2");
    expect(started()).toHaveLength(before);
  });

  it("says it failed, and hands PopOS nothing, when the calls don't work", async () => {
    answers = failing;
    await expect(run(...FIRST)).rejects.toThrow(
      /don't work yet\. Making a room got 500/u
    );
    expect(existsSync(files().popos)).toBeFalsy();
    answers = undefined;
    await run("acme");
    expect(existsSync(files().popos)).toBeTruthy();
    // What it said may be of before a change that doesn't work.
    answers = failing;
    await expect(run("acme")).rejects.toThrow(/don't work yet/u);
    expect(existsSync(files().popos)).toBeFalsy();
  });
});

const listening = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const at = server.address();
  return `http://127.0.0.1:${typeof at === "object" ? at?.port : ""}`;
};

describe("what agents need to have a voice", () => {
  let server: Server;
  let base = "";
  let status = 200;
  let seen: { headers: IncomingHttpHeaders; path: string }[] = [];

  beforeEach(async () => {
    status = 200;
    seen = [];
    server = createServer((req, res) => {
      seen.push({ headers: req.headers, path: req.url ?? "" });
      res.writeHead(status).end();
    });
    base = await listening(server);
  });

  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  it.each([
    "http://popos.example.com",
    "https://popos.example.com/app",
    "https://someone@popos.example.com",
    "popos.example.com",
  ])("doesn't take %s for PopOS's address", (address) => {
    expect(() => checkAgentsUrl(address)).toThrow(/--agents must be/u);
    expect(checkAgentsUrl("https://popos.example.com/")).toBe(
      "https://popos.example.com"
    );
  });

  it("asks both companies whether they take their key, and never says it", async () => {
    const keys = { deepgram: "deepgram-key", elevenlabs: "elevenlabs-key" };
    const at = { deepgram: base, elevenlabs: base };
    await tryKeys(keys, at);
    expect(seen.map((one) => one.path)).toStrictEqual([
      "/v1/auth/token",
      "/v2/voices?page_size=1",
    ]);
    expect(seen[0]?.headers.authorization).toBe("Token deepgram-key");
    expect(seen[1]?.headers["xi-api-key"]).toBe("elevenlabs-key");
    status = 401;
    const error = await tryKeys(keys, at).catch(String);
    expect(error).toBe("Error: Deepgram answered 401 to its key");
    server.closeAllConnections();
    server.close();
    await expect(tryKeys(keys, at)).rejects.toThrow("Deepgram didn't answer");
  });

  it("knows whether PopOS takes the token", async () => {
    await expect(poposListens(base, "a-token")).resolves.toBeTruthy();
    expect(seen[0]).toMatchObject({
      headers: { authorization: "Bearer a-token" },
      path: "/voice-bridge/events",
    });
    status = 401;
    await expect(poposListens(base, "a-token")).resolves.toBeFalsy();
  });
});

describe("trying the calls out", () => {
  let voice: FakeVoiceService;
  let livekit: Server;
  // What LiveKit answers to no credential, to one, and to one taken back.
  let door = { gone: 401, none: 401, one: 200 };
  let reach: Reach;

  beforeEach(async () => {
    door = { gone: 401, none: 401, one: 200 };
    voice = new FakeVoiceService();
    livekit = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer made-for-u:popos-check") {
        res.writeHead(door.none).end();
        return;
      }
      const gone = voice.asked.some((one) =>
        one.path.endsWith("/people/u:popos-check")
      );
      res.writeHead(gone ? door.gone : door.one).end();
    });
    reach = {
      livekit: await listening(livekit),
      token: VOICE_TOKEN,
      voice: await listening(voice.server),
    };
  });

  afterEach(() => {
    for (const server of [livekit, voice.server]) {
      server.closeAllConnections();
      server.close();
    }
  });

  it("makes a room of its own, and leaves none", async () => {
    await tryOut(reach);
    expect(voice.asked.map((one) => one.path.split("/")[0])).toStrictEqual([
      "POST ",
      "GET ",
      "POST ",
      "DELETE ",
      "DELETE ",
      "GET ",
    ]);
    expect(voice.rooms.size).toBe(0);
  });

  it("says what failed first when the room can't be closed either", async () => {
    door.one = 401;
    // As it answers for a room it lost.
    livekit.on("request", () => {
      voice.rooms.clear();
    });
    await expect(tryOut(reach)).rejects.toThrow(
      "Using it at LiveKit's signalling got 401, not 200"
    );
    expect(voice.asked.at(-1)?.path).toMatch(/^DELETE /u);
  });

  it.each([
    ["another token", () => ({ token: "x".repeat(40) }), "401, not 204"],
    [
      "a voice service that LiveKit refuses",
      () => {
        voice.status = 500;
        return {};
      },
      "500, not 204",
    ],
    [
      "a room that stays",
      () => {
        voice.deaf = true;
        return {};
      },
      "200, not 404",
    ],
    [
      "a signalling that lets anyone in",
      () => {
        door.none = 200;
        return {};
      },
      "200, not 401",
    ],
    [
      "a signalling that knows no credential of this voice service",
      () => {
        door.one = 401;
        return {};
      },
      "401, not 200",
    ],
    [
      "a voice service that takes no credential back",
      () => {
        door.gone = 200;
        return {};
      },
      "without its commit 1f10022 leaves working, got 200, not 401",
    ],
  ])("fails with %s, and never says the token", async (_name, broken, why) => {
    const wrong = { ...reach, ...broken() };
    const error = await tryOut(wrong).catch(String);
    expect(error).toContain(why);
    expect(error).not.toContain(wrong.token);
    expect(error).not.toContain("made-for-");
  });
});
