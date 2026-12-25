// Port 443 of the calls, made by ops/calls-host.ts with the real LiveKit: a
// certificate from an ACME authority that finds the host as Let's Encrypt does,
// sound between browsers that may use nothing else, and a relay that reaches
// nothing but the media. Linux only: this host gets a public address, and it
// takes port 443. Runs with CALLS_HOST_PROOF=1, and takes away what it made.
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { connect as connectPlain } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { connect } from "node:tls";
import type { TLSSocket } from "node:tls";

import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { callsHost, filesOf, parseOptions, projectOf } from "../ops/calls-host";
import { parseEnv } from "../ops/installation";
import { docker as run } from "../ops/new-client";
import { tryTurn } from "../ops/turn";
import { FAKE_DEVICES } from "./helpers/call-media";
import { container, docker, quiet, voiceImage } from "./helpers/calls-host";
import { LiveKitApi } from "./helpers/livekit-api";
import { waitFor } from "./helpers/postgres-page";
import { freePort } from "./helpers/postgres-proof";
import { TurnClient } from "./helpers/turn-client";
import type { TurnKey } from "./helpers/turn-client";

const PRIVATE = "127.0.0.1";
// Of nobody (RFC 5737), and LiveKit takes it for any other public one.
const PUBLIC = "203.0.113.7";
const DOMAIN = "turn.proof.example";
const PEBBLE =
  "ghcr.io/letsencrypt/pebble:2.10.3@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef";
const MEDIA = path.join(import.meta.dirname, "..", "deploy", "calls.yaml");
const TURN = path.join(import.meta.dirname, "..", "deploy", "calls-turn.yaml");
const TURN_IMAGE = /image: (?<ref>traefik\S+)/u.exec(
  readFileSync(TURN, "utf-8")
)?.groups?.ref;

declare global {
  interface Window {
    lines: RTCPeerConnection[];
  }
}

// With a microphone, and only through TURN.
const comeIn = async (
  tab: Page,
  page: string,
  livekit: string,
  credential: string
): Promise<void> => {
  await tab.addInitScript(() => {
    window.lines = [];
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(...given: ConstructorParameters<typeof RTCPeerConnection>) {
        super(...given);
        window.lines.push(this);
      }
    };
  });
  await tab.goto(page);
  await tab.addScriptTag({
    path: createRequire(import.meta.url).resolve("livekit-client"),
  });
  await tab.evaluate(
    async ([url, token]) => {
      const { LivekitClient } = window;
      const room = new LivekitClient.Room();
      window.arriving = () =>
        [...room.remoteParticipants.values()]
          .flatMap((one) => [...one.trackPublications.values()])
          .reduce((all, { track }) => all + (track?.currentBitrate ?? 0), 0);
      await room.connect(url, token, {
        rtcConfig: { iceTransportPolicy: "relay" },
      });
      await room.localParticipant.setMicrophoneEnabled(true);
    },
    [livekit.replace(/^http/u, "ws"), credential] as const
  );
};

// What the browser was given for TURN, and how its sound goes.
const servers = async (tab: Page): Promise<RTCIceServer[]> =>
  await tab.evaluate(() =>
    window.lines.flatMap((line) => line.getConfiguration().iceServers ?? [])
  );
const ways = async (tab: Page): Promise<string[]> =>
  await tab.evaluate(async () => {
    const reports = await Promise.all(
      window.lines.map(async (line) => await line.getStats())
    );
    return reports.flatMap((report) => {
      const all: unknown[] = [...report.values()];
      const those = all.filter(
        (one): one is Record<string, unknown> =>
          typeof one === "object" && one !== null
      );
      return those
        .filter(
          (one) => one.type === "candidate-pair" && one.state === "succeeded"
        )
        .map((pair) => {
          const local = those.find((one) => one.id === pair.localCandidateId);
          return String(local?.relayProtocol);
        });
    });
  });

const address = async (verb: "add" | "del"): Promise<void> => {
  await docker(
    "run",
    "--rm",
    "--network=host",
    "--cap-add=NET_ADMIN",
    "--entrypoint=ip",
    TURN_IMAGE ?? "",
    "address",
    verb,
    `${PUBLIC}/32`,
    "dev",
    "lo"
  );
};

// Seen once in CI, with nothing here that would be on it: the next time says who.
const whoHoldsThePort = async (): Promise<string> => {
  const [lines, containers] = await Promise.all([
    docker(
      "run",
      "--rm",
      "--network=host",
      "--pid=host",
      "--privileged",
      "--entrypoint=sh",
      TURN_IMAGE ?? "",
      "-c",
      "netstat -tanp | grep ':443 ' || echo nobody"
    ),
    docker("ps", "--all", "--format", "{{.Names}} {{.Status}} {{.Ports}}"),
  ]);
  return `On port 443:\n${lines}\nContainers:\n${containers}`;
};

const keyOf = async (tab: Page): Promise<TurnKey> => {
  const [server] = await servers(tab);
  return {
    credential: String(server?.credential),
    username: server?.username ?? "",
  };
};

describe.skipIf(
  process.env.CALLS_HOST_PROOF !== "1" || process.platform !== "linux"
)("port 443 of the calls", () => {
  const tag = randomBytes(4).toString("hex");
  const slug = `proof-${tag}-turn`;
  const said: string[] = [];
  let base = "";
  let root = "";
  let mine = false;
  let media = MEDIA;
  let authority = "";
  let image: Awaited<ReturnType<typeof voiceImage>> | undefined;
  let browser: Browser | undefined;

  // The root it made for itself this time.
  const theRoot = async (): Promise<string> => {
    authority ||= await docker(
      "exec",
      container(slug, "turn"),
      "wget",
      "--no-check-certificate",
      "-qO-",
      "https://pebble:15000/roots/0"
    );
    return authority;
  };
  // One question on a line of its own.
  const ask = async (
    how: (client: TurnClient) => Promise<number>
  ): Promise<number> => {
    const client = await TurnClient.open(PRIVATE, DOMAIN, await theRoot());
    try {
      return await how(client);
    } finally {
      client.close();
    }
  };
  // The command, with that authority in the place of Let's Encrypt.
  const install = async (...more: string[]): Promise<void> => {
    const options = parseOptions([slug, ...more, "--root", root]);
    await callsHost(options, {
      docker: async (args) => {
        const all = args.map((arg) => (arg === MEDIA ? media : arg));
        const at = all.indexOf(TURN);
        if (at !== -1) {
          all.splice(at + 1, 0, "--file", path.join(base, "authority.yaml"));
        }
        try {
          return await run(all);
        } catch (error) {
          if (String(error).includes("address already in use")) {
            // oxlint-disable-next-line no-console -- for whoever reads the failure
            console.error(await whoHoldsThePort());
          }
          throw error;
        }
      },
      names: async () => await Promise.resolve({ v4: [PUBLIC], v6: [] }),
      say: (line) => {
        said.push(line);
      },
      tryTurn: async (reach) => {
        await tryTurn({ ...reach, ca: await theRoot() });
      },
    });
  };
  const livekit = (): LiveKitApi => {
    const { popos, secrets } = filesOf(root, slug);
    const {
      POPOS_CALLS_LIVEKIT_KEY: key = "",
      POPOS_CALLS_LIVEKIT_SECRET: secret = "",
    } = parseEnv(readFileSync(secrets, "utf-8"));
    const { TUCANO_LIVEKIT_URL: url = "" } = parseEnv(
      readFileSync(popos, "utf-8")
    );
    return new LiveKitApi(url, key, secret);
  };
  const setting = (name: string): string =>
    parseEnv(readFileSync(filesOf(root, slug).settings, "utf-8"))[name] ?? "";

  // Two people in a room, each in a tab.
  const meet = async (room: string): Promise<Page[]> => {
    const api = livekit();
    await api.ask("CreateRoom", { emptyTimeout: 300, name: room });
    const site = createServer((_req, res) => {
      res
        .writeHead(200, { "content-type": "text/html" })
        .end("<title>x</title>");
    });
    await new Promise<void>((resolve) => {
      site.listen(0, PRIVATE, resolve);
    });
    const at = site.address();
    const page = `http://${PRIVATE}:${typeof at === "object" ? at?.port : ""}`;
    try {
      return await Promise.all(
        ["ana", "bia"].map(async (who) => {
          const tab = await browser?.newPage();
          if (tab === undefined) {
            throw new Error("There is no browser");
          }
          const token = api.token(
            { canPublish: true, canSubscribe: true, room, roomJoin: true },
            { sub: `u:${who}` }
          );
          await comeIn(tab, page, api.url, token);
          return tab;
        })
      );
    } finally {
      site.close();
    }
  };

  beforeAll(async () => {
    base = mkdtempSync(path.join(tmpdir(), "popos-calls-turn-"));
    root = path.join(base, "calls");
    image = await voiceImage(tag, path.join(base, "voice"));
    const { dir, settings } = filesOf(root, slug);
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const ports = await Promise.all(
      ["SIGNAL", "TCP", "UDP", "VOICE"].map(
        async (name) => `POPOS_CALLS_${name}_PORT=${await freePort()}\n`
      )
    );
    writeFileSync(settings, ports.join(""), { mode: 0o600 });
    // What Pebble's own HTTPS is signed with comes in its image.
    const pebble = await docker("create", "--quiet", PEBBLE);
    await docker(
      "cp",
      `${pebble}:/test/certs/pebble.minica.pem`,
      path.join(base, "minica.pem")
    );
    await docker("rm", pebble);
    writeFileSync(
      path.join(base, "pebble.json"),
      JSON.stringify({
        pebble: {
          certificate: "/test/certs/localhost/cert.pem",
          httpPort: 80,
          listenAddress: "0.0.0.0:14000",
          managementListenAddress: "0.0.0.0:15000",
          privateKey: "/test/certs/localhost/key.pem",
          tlsPort: 443,
        },
      }),
      { mode: 0o644 }
    );
    writeFileSync(
      path.join(base, "authority.yaml"),
      JSON.stringify({
        services: {
          pebble: {
            command: ["-config", "/pebble.json"],
            environment: { PEBBLE_VA_NOSLEEP: "1" },
            // It finds the name by the public address, from outside this host's programs.
            extra_hosts: [`${DOMAIN}:${PUBLIC}`],
            image: PEBBLE,
            networks: ["turn"],
            volumes: [`${path.join(base, "pebble.json")}:/pebble.json:ro`],
          },
          turn: {
            depends_on: { pebble: { condition: "service_started" } },
            environment: {
              LEGO_CA_CERTIFICATES: "/minica.pem",
              TRAEFIK_CERTIFICATESRESOLVERS_PUBLIC_ACME_CASERVER:
                "https://pebble:14000/dir",
            },
            volumes: [`${path.join(base, "minica.pem")}:/minica.pem:ro`],
          },
        },
      })
    );
    const here = Object.values(networkInterfaces()).flat();
    if (!here.some((one) => one?.address === PUBLIC)) {
      await address("add");
      mine = true;
    }
    browser = await chromium.launch({
      args: [
        ...FAKE_DEVICES,
        `--host-resolver-rules=MAP ${DOMAIN} ${PUBLIC}`,
        "--ignore-certificate-errors",
      ],
    });
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
    await quiet(
      "rm",
      "--force",
      ...["turn", "turn-files", "pebble", "voice", "livekit"].map((service) =>
        container(slug, service)
      )
    );
    for (const network of ["calls", "turn"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await quiet("network", "rm", "--force", `${projectOf(slug)}_${network}`);
    }
    await quiet("volume", "rm", "--force", `${projectOf(slug)}_certificates`);
    if (mine) {
      await address("del");
    }
    await image?.drop?.();
    if (base !== "") {
      rmSync(base, { force: true, recursive: true });
    }
  }, 120_000);

  it("gets a certificate and answers, with nothing else published", async () => {
    await install(
      "--private-ip",
      PRIVATE,
      "--public-ip",
      PUBLIC,
      "--voice-image",
      image?.ref ?? "",
      "--turn-domain",
      DOMAIN
    );
    expect(said.at(-1)).toContain(`Port 443 answers as ${DOMAIN}`);
    const published = async (service: string): Promise<string[]> => {
      const text = await docker(
        "inspect",
        "--format",
        "{{range $port, $all := .HostConfig.PortBindings}}{{range $all}}{{println .HostIp $port}}{{end}}{{end}}",
        container(slug, service)
      );
      return text.split("\n").toSorted();
    };
    await expect(published("turn")).resolves.toStrictEqual(["0.0.0.0 443/tcp"]);
    await expect(published("livekit")).resolves.toStrictEqual(
      [
        `0.0.0.0 ${setting("POPOS_CALLS_TCP_PORT")}/tcp`,
        `0.0.0.0 ${setting("POPOS_CALLS_UDP_PORT")}/udp`,
        `${PRIVATE} 7880/tcp`,
      ].toSorted()
    );
    const rights = await docker(
      "inspect",
      "--format",
      "{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.CapAdd}} {{.HostConfig.SecurityOpt}}",
      container(slug, "turn")
    );
    expect(rights).toBe("57880:57880 true [ALL] [] [no-new-privileges:true]");
  }, 400_000);

  it("shows the internet one name and nothing of its own", async () => {
    const mounts = await docker(
      "inspect",
      "--format",
      "{{range .Mounts}}{{println .Type .Name .Destination}}{{end}}",
      container(slug, "turn")
    );
    // And the test's own authority.
    expect(mounts.split("\n").toSorted()).toStrictEqual([
      "bind  /minica.pem",
      `volume ${projectOf(slug)}_certificates /certificates`,
    ]);
    // Its API and its dashboard, had it any.
    const listening = await docker(
      "exec",
      container(slug, "turn"),
      "sh",
      "-c",
      "cat /proc/net/tcp /proc/net/tcp6 | awk '$4 == \"0A\" {print $2}' | grep -v 0B00007F"
    );
    expect(
      listening.split("\n").map((line) => line.split(":").at(-1))
    ).toStrictEqual(["01BB"]);

    // Another name gets no certificate, whether or not it asks for one.
    const ca = await theRoot();
    for (const servername of ["other.proof.example", ""]) {
      const socket = connect({
        host: PRIVATE,
        port: 443,
        rejectUnauthorized: false,
        servername,
      });
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await expect(
        once(socket, "secureConnect", { signal: AbortSignal.timeout(5000) })
      ).rejects.toThrow(/alert|disconnected|reset|closed/iu);
      socket.destroy();
    }

    // Nor does it believe who a connection says it is from.
    const plain = connectPlain({ host: PRIVATE, port: 443 });
    await once(plain, "connect");
    plain.write("PROXY TCP4 198.51.100.1 203.0.113.7 40000 443\r\n");
    const claimed = connect({ ca, servername: DOMAIN, socket: plain });
    await expect(
      once(claimed, "secureConnect", { signal: AbortSignal.timeout(5000) })
    ).rejects.toThrow(/alert|disconnected|reset|closed|aborted|wrong/iu);
    claimed.destroy();
  }, 60_000);

  it("reaches LiveKit and not the voice service", async () => {
    const reaches = async (service: string, port: string): Promise<string> =>
      await docker(
        "exec",
        container(slug, "turn"),
        "sh",
        "-c",
        `nc -z -w 3 ${service} ${port} && echo reached || echo not reached`
      );
    // By its name, LiveKit keeps this network out of its media (deploy/calls.yaml).
    await docker(
      "exec",
      container(slug, "livekit"),
      "test",
      "-e",
      "/sys/class/net/turn0"
    );
    const voice = await docker(
      "inspect",
      "--format",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
      container(slug, "voice")
    );
    expect(voice).toMatch(/^[\d.]+$/u);
    await expect(reaches("livekit", "5349")).resolves.toBe("reached");
    await expect(reaches("voice", "7890")).resolves.toBe("not reached");
    await expect(reaches(voice, "7890")).resolves.toBe("not reached");
  }, 60_000);

  it("holds few connections of one address, and none that says nothing", async () => {
    const ca = await theRoot();
    const lines: TLSSocket[] = Array.from({ length: 340 }, () =>
      connect({ ca, host: PRIVATE, port: 443, servername: DOMAIN })
    );
    const silent = connectPlain({ host: PRIVATE, port: 443 });
    const since = Date.now();
    let left = 0;
    silent.on("close", () => {
      left = Date.now() - since;
    });
    // Whoever connects and says nothing gets no answer, only the end.
    silent.on("error", () => {
      silent.destroy();
    });
    silent.resume();
    // Whoever is refused gets an error, an end or both.
    const how = lines.map(async (line) => {
      line.on("error", () => {
        line.destroy();
      });
      return await Promise.race([
        once(line, "secureConnect").then(() => "open"),
        once(line, "close").then(() => "ended"),
      ]).catch(() => "ended");
    });
    try {
      const all = await Promise.all(how);
      expect(all.filter((one) => one === "open")).toHaveLength(300);
      await waitFor("the end of the silent one", () => left > 0, 20_000);
      expect(left).toBeLessThan(15_000);
    } finally {
      for (const line of lines) {
        line.destroy();
      }
      silent.destroy();
    }
    // They count no more once they are gone.
    await waitFor(
      "room for another",
      async () => {
        try {
          await tryTurn({ ca, domain: DOMAIN });
          return true;
        } catch {
          return false;
        }
      },
      10_000
    );
  }, 90_000);

  it("carries sound between two browsers that may use nothing else", async () => {
    const tabs = await meet("sound");
    await Promise.all(
      tabs.map(async (tab) => {
        await waitFor(
          "the other's sound",
          async () => (await tab.evaluate(() => window.arriving())) > 1000,
          60_000
        );
      })
    );
    const [tab] = tabs;
    if (tab === undefined) {
      throw new Error("Nobody came in");
    }
    const given = await servers(tab);
    const relays = given
      .flatMap((one) => one.urls)
      .filter((url) => url.startsWith("turn"));
    expect(new Set(relays)).toStrictEqual(
      new Set([`turns:${DOMAIN}:443?transport=tcp`])
    );
    expect(new Set(await ways(tab))).toStrictEqual(new Set(["tls"]));
    await Promise.all(
      tabs.map(async (one) => {
        await one.close();
      })
    );
  }, 180_000);

  it("relays to the media port of its own address and nowhere else", async () => {
    const [tab, other] = await meet("relay");
    if (tab === undefined) {
      throw new Error("Nobody came in");
    }
    const key = await keyOf(tab);
    const client = await TurnClient.open(PRIVATE, DOMAIN, await theRoot());
    const listener = createSocket("udp4");
    const arrived: string[] = [];
    listener.on("message", (data) => {
      arrived.push(String(data));
    });
    try {
      await expect(client.allocate(key)).resolves.toBe(0);
      const inside = await docker(
        "inspect",
        "--format",
        "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{.Gateway}} {{end}}",
        container(slug, "livekit")
      );
      for (const ip of [
        ...inside.split(" "),
        "127.0.0.1",
        "0.0.0.0",
        "10.0.0.2",
        "100.64.0.9",
        "169.254.169.254",
        "172.17.0.1",
        "192.168.1.1",
        // Public, beside its own and far from it.
        "203.0.113.6",
        "198.51.100.1",
        "1.1.1.1",
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one question at a time on a line
        expect([ip, await client.permit(ip, key)]).toStrictEqual([ip, 403]);
      }
      await expect(client.permit(PUBLIC, key)).resolves.toBe(0);

      // Of its own address, only the media port, though the way there is open.
      await new Promise<void>((resolve) => {
        listener.bind(0, "0.0.0.0", resolve);
      });
      const { port } = listener.address();
      client.send(PUBLIC, port, "through the relay");
      await docker(
        "exec",
        container(slug, "livekit"),
        "sh",
        "-c",
        `echo straight | nc -u -w 1 ${PUBLIC} ${port}`
      ).catch(String);
      await waitFor("what went straight", () => arrived.length > 0, 10_000);
      expect(arrived).toStrictEqual(["straight\n"]);
    } finally {
      listener.close();
      client.close();
      await tab.close();
      await other?.close();
    }
  }, 180_000);

  it("opens no relay without a credential of its own, nor one over TCP", async () => {
    const [tab, other] = await meet("refused");
    if (tab === undefined) {
      throw new Error("Nobody came in");
    }
    const key = await keyOf(tab);
    await expect(ask(async (one) => await one.allocate())).resolves.toBe(401);
    const guessed = { ...key, credential: "guessed" };
    await expect(
      ask(async (one) => await one.allocate(guessed))
    ).resolves.not.toBe(0);
    await expect(
      ask(async (one) => await one.allocateTcp(key))
    ).resolves.not.toBe(0);
    await expect(ask(async (one) => await one.allocate(key))).resolves.toBe(0);
    await tab.close();
    await other?.close();
  }, 180_000);

  it("opens no relay with a credential whose time is over", async () => {
    const short = path.join(base, "calls.yaml");
    const text = readFileSync(MEDIA, "utf-8");
    expect(text).toContain("ttl_seconds: 300");
    writeFileSync(short, text.replace("ttl_seconds: 300", "ttl_seconds: 5"));
    media = short;
    await install();
    const [tab, other] = await meet("late");
    if (tab === undefined) {
      throw new Error("Nobody came in");
    }
    const key = await keyOf(tab);
    const opened = async (): Promise<number> =>
      await ask(async (one) => await one.allocate(key));
    await expect(opened()).resolves.toBe(0);
    await new Promise((resolve) => {
      setTimeout(resolve, 6500);
    });
    await expect(opened()).resolves.not.toBe(0);
    await tab.close();
    await other?.close();
  }, 180_000);

  it("closes the port when the name is taken away", async () => {
    media = MEDIA;
    await install("--turn-domain", "none");
    await expect(tryTurn({ domain: DOMAIN })).rejects.toThrow(/ECONNREFUSED/u);
    await expect(docker("inspect", container(slug, "turn"))).rejects.toThrow(
      /no such object/iu
    );
  }, 180_000);

  it("never said a secret", () => {
    const secrets = Object.values(
      parseEnv(readFileSync(filesOf(root, slug).secrets, "utf-8"))
    );
    expect(secrets).toHaveLength(3);
    const all = said.join("\n");
    expect(secrets.filter((secret) => all.includes(secret))).toStrictEqual([]);
  });
});
