// The media of two companies' calls on one host, made by the real command
// (ops/calls-host.ts) with the real LiveKit, and what makes it safe to use: what
// is private stays private, nobody comes back in with an old credential, and a
// LiveKit that dies comes back empty (docs/adr/0015-porta-da-reuniao.md). Needs
// Docker, and Chromium for the sound, and runs only with CALLS_HOST_PROOF=1. The
// voice service is a private repository, so a stand-in takes its place;
// CALLS_VOICE_IMAGE=<ref> runs the real one. It takes away what it made, by exact
// name.
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { chromium } from "playwright";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  callsHost as makeCalls,
  filesOf,
  parseOptions,
  projectOf,
} from "../ops/calls-host";
import { parseEnv } from "../ops/installation";
import { dockerUntil } from "../ops/new-client";
import { FAKE_DEVICES } from "./helpers/call-media";
import {
  container,
  docker,
  logs,
  operator,
  quiet,
  voiceImage,
} from "./helpers/calls-host";
import type { Said } from "./helpers/calls-host";
import { LiveKitApi } from "./helpers/livekit-api";
import { shown } from "./helpers/ops-output";
import { waitFor } from "./helpers/postgres-page";
import { freePort } from "./helpers/postgres-proof";

const PRIVATE = "127.0.0.1";
// As a browser opens LiveKit's signalling: the status it gets, 101 when it is in.
const enter = async (
  livekit: string,
  credential: string
): Promise<{ leave: () => void; status: number }> => {
  const url = new URL("/rtc", livekit);
  url.search = String(
    new URLSearchParams({ access_token: credential, protocol: "16" })
  );
  const socket = new WebSocket(url.href.replace(/^http/u, "ws"));
  const opened = await new Promise<boolean>((resolve) => {
    socket.addEventListener("open", () => {
      resolve(true);
    });
    socket.addEventListener("error", () => {
      resolve(false);
    });
  });
  if (opened) {
    return {
      leave: () => {
        socket.close();
      },
      status: 101,
    };
  }
  // The reason, which a WebSocket keeps to itself.
  url.pathname = "/rtc/validate";
  const { status } = await fetch(url, { signal: AbortSignal.timeout(5000) });
  return { leave: () => {}, status };
};

declare global {
  interface Window {
    LivekitClient: typeof import("livekit-client");
    arriving: () => number;
  }
}

// Comes in with a microphone, by the ports alone: no PopOS in between.
const comeIn = async (
  tab: Page,
  page: string,
  livekit: string,
  credential: string
): Promise<void> => {
  await tab.goto(page);
  await tab.addScriptTag({
    path: createRequire(import.meta.url).resolve("livekit-client"),
  });
  await tab.evaluate(
    async ([url, token]) => {
      const { LivekitClient } = window;
      const room = new LivekitClient.Room();
      // Bits a second of what comes from the others.
      window.arriving = () =>
        [...room.remoteParticipants.values()]
          .flatMap((one) => [...one.trackPublications.values()])
          .reduce((all, { track }) => all + (track?.currentBitrate ?? 0), 0);
      await room.connect(url, token);
      await room.localParticipant.setMicrophoneEnabled(true);
    },
    [livekit.replace(/^http/u, "ws"), credential] as const
  );
};

describe.skipIf(process.env.CALLS_HOST_PROOF !== "1")(
  "the media made by calls-host",
  () => {
    const tag = randomBytes(4).toString("hex");
    const alpha = `proof-${tag}-alpha`;
    const beta = `proof-${tag}-beta`;
    let base = "";
    let root = "";
    let image: Awaited<ReturnType<typeof voiceImage>> | undefined;
    let said = "";

    const secretsOf = (slug: string) =>
      parseEnv(readFileSync(filesOf(root, slug).secrets, "utf-8"));
    const popos = (slug: string) =>
      parseEnv(readFileSync(filesOf(root, slug).popos, "utf-8"));
    const livekitOf = (slug: string): LiveKitApi => {
      const {
        POPOS_CALLS_LIVEKIT_KEY: key = "",
        POPOS_CALLS_LIVEKIT_SECRET: secret = "",
      } = secretsOf(slug);
      return new LiveKitApi(popos(slug).TUCANO_LIVEKIT_URL ?? "", key, secret);
    };
    // The voice service as PopOS asks it for things.
    const voice = async (
      slug: string,
      method: string,
      where: string,
      body?: object
    ): Promise<Response> => {
      const { TUCANO_VOICE_TOKEN: token, TUCANO_VOICE_URL: url } = popos(slug);
      return await fetch(new URL(`/v1/calls${where}`, url), {
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-agentes-org": slug,
        },
        method,
        signal: AbortSignal.timeout(10_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    };
    const open = async (slug: string, callId: string): Promise<void> => {
      const made = await voice(slug, "POST", "", {
        callId,
        kind: "channel",
        orgId: slug,
      });
      expect(made.status).toBe(204);
    };
    const credential = async (
      slug: string,
      callId: string,
      who: string
    ): Promise<string> => {
      const answer = await voice(slug, "POST", `/${callId}/tokens`, {
        identity: `u:${who}`,
        kind: "person",
        name: who,
        publish: { audio: true, screen: false, video: true },
        reopen: false,
        ttlSeconds: 600,
      });
      const body: unknown = await answer.json();
      return typeof body === "object" && body !== null && "token" in body
        ? String(body.token)
        : "";
    };

    const callsHost = async (args: string[], until?: string): Promise<Said> => {
      const ran = await operator(
        "calls-host",
        [...args, "--root", root],
        until
      );
      said += ran.out;
      return ran;
    };
    const install = (slug: string, ...more: string[]): string[] => [
      slug,
      "--private-ip",
      PRIVATE,
      "--public-ip",
      PRIVATE,
      "--voice-image",
      image?.ref ?? "",
      ...more,
    ];
    // Ports of its own, as an operator sets them before the first run.
    const portsFor = async (slug: string): Promise<void> => {
      const { dir, settings } = filesOf(root, slug);
      mkdirSync(dir, { mode: 0o700, recursive: true });
      const ports = await Promise.all(
        ["SIGNAL", "TCP", "UDP", "VOICE"].map(
          async (name) => `POPOS_CALLS_${name}_PORT=${await freePort()}\n`
        )
      );
      writeFileSync(settings, ports.join(""), { mode: 0o600 });
    };

    beforeAll(async () => {
      base =
        process.platform === "darwin"
          ? path.join(homedir(), ".cache")
          : tmpdir();
      mkdirSync(base, { recursive: true });
      base = mkdtempSync(path.join(base, "popos-calls-host-"));
      root = path.join(base, "calls");
      image = await voiceImage(tag, path.join(base, "voice"));
    }, 300_000);

    afterAll(async () => {
      for (const slug of [alpha, beta]) {
        const names = ["agents", "livekit", "voice"].map((service) =>
          container(slug, service)
        );
        // oxlint-disable-next-line no-await-in-loop -- a network goes after what is on it
        await quiet("rm", "--force", ...names);
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        await quiet("network", "rm", "--force", `${projectOf(slug)}_calls`);
      }
      await image?.drop?.();
      if (base !== "") {
        rmSync(base, { force: true, recursive: true });
      }
    }, 120_000);

    it("checks everything and makes nothing on a dry run", async () => {
      const { code, out } = await callsHost(install(alpha, "--dry-run"));
      expect(out).toContain("Nothing was written or started");
      expect(code).toBe(0);
      expect(existsSync(root)).toBeFalsy();
    }, 120_000);

    it("finishes a run that was killed, with the same secrets, and one beside it", async () => {
      await portsFor(alpha);
      await callsHost(install(alpha), "Files ready");
      const before = readFileSync(filesOf(root, alpha).secrets, "utf-8");
      await portsFor(beta);
      const first = await callsHost(install(alpha));
      expect(shown(first.out)).toContain("a room was made and closed");
      expect(first.code).toBe(0);
      expect(readFileSync(filesOf(root, alpha).secrets, "utf-8")).toBe(before);
      const second = await callsHost(install(beta));
      expect(shown(second.out)).toContain("a room was made and closed");
      expect(secretsOf(beta)).not.toStrictEqual(secretsOf(alpha));
    }, 400_000);

    it("publishes only the media beyond the private address, from programs with no rights", async () => {
      const published = async (service: string): Promise<string[]> => {
        const text = await docker(
          "inspect",
          "--format",
          "{{range $port, $all := .HostConfig.PortBindings}}{{range $all}}{{println .HostIp $port}}{{end}}{{end}}",
          container(alpha, service)
        );
        return text.split("\n").toSorted();
      };
      const { POPOS_CALLS_TCP_PORT: tcp, POPOS_CALLS_UDP_PORT: udp } = parseEnv(
        readFileSync(filesOf(root, alpha).settings, "utf-8")
      );
      await expect(published("livekit")).resolves.toStrictEqual(
        [
          `0.0.0.0 ${tcp}/tcp`,
          `0.0.0.0 ${udp}/udp`,
          `${PRIVATE} 7880/tcp`,
        ].toSorted()
      );
      await expect(published("voice")).resolves.toStrictEqual([
        `${PRIVATE} 7890/tcp`,
      ]);
      const rights = await docker(
        "inspect",
        "--format",
        "{{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}",
        container(alpha, "livekit"),
        container(alpha, "voice")
      );
      expect(new Set(rights.split("\n"))).toStrictEqual(
        new Set(["57880:57880 true [ALL] [no-new-privileges:true]"])
      );
    }, 60_000);

    it("lets nobody in with a credential of a closed room, of before they were taken out, or of another company", async () => {
      const livekit = livekitOf(alpha);
      await open(alpha, "one");
      const old = await credential(alpha, "one", "ana");
      const ana = await enter(livekit.url, old);
      expect(ana.status).toBe(101);
      await expect(livekit.people("one")).resolves.toStrictEqual(["u:ana"]);
      const elsewhere = await enter(livekitOf(beta).url, old);
      expect(elsewhere.status).toBe(401);

      // The credential has to be of an earlier second than the cut.
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      // The voice service has to tell LiveKit since when.
      const cut = await voice(alpha, "DELETE", "/one/people/u%3Aana");
      expect(cut.status).toBe(204);
      const again = await enter(livekit.url, old);
      expect(again.status).toBe(401);
      const bia = await credential(alpha, "one", "bia");
      const closed = await voice(alpha, "DELETE", "/one");
      expect(closed.status).toBe(204);
      const late = await enter(livekit.url, bia);
      expect(late.status).toBe(404);
      await expect(livekit.people("one")).resolves.toBeUndefined();
    }, 60_000);

    // With Redis it came back with them still in it, for over a minute, and
    // refused to take them out.
    it("comes back empty when LiveKit dies with someone inside, and works again", async () => {
      const livekit = livekitOf(alpha);
      await open(alpha, "ghost");
      const token = await credential(alpha, "ghost", "ana");
      const ana = await enter(livekit.url, token);
      expect(ana.status).toBe(101);
      const starts = async (): Promise<string> =>
        await docker(
          "inspect",
          "--format",
          "{{.State.StartedAt}}",
          container(alpha, "livekit")
        );
      const before = await starts();
      // From inside, so Docker sees a program that died, not one it was told to stop.
      await docker(
        "exec",
        container(alpha, "livekit"),
        "killall",
        "-9",
        "livekit-server"
      ).catch(String);
      await waitFor(
        "LiveKit to come back",
        async () => {
          try {
            const { ok } = await fetch(livekit.url, {
              signal: AbortSignal.timeout(2000),
            });
            return ok && (await starts()) !== before;
          } catch {
            return false;
          }
        },
        60_000
      );
      await expect(livekit.people("ghost")).resolves.toBeUndefined();
      const again = await enter(livekit.url, token);
      expect(again.status).toBe(404);
      const answer = await voice(alpha, "GET", "/ghost/people");
      expect(answer.status).toBe(404);
      await open(alpha, "after");
      const next = await enter(
        livekit.url,
        await credential(alpha, "after", "ana")
      );
      expect(next.status).toBe(101);
      next.leave();
    }, 120_000);

    it("carries sound between two browsers", async () => {
      const livekit = livekitOf(alpha);
      await open(alpha, "sound");
      const site = createServer((_req, res) => {
        res
          .writeHead(200, { "content-type": "text/html" })
          .end("<title>x</title>");
      });
      await new Promise<void>((resolve) => {
        site.listen(0, "127.0.0.1", resolve);
      });
      const at = site.address();
      const page = `http://127.0.0.1:${typeof at === "object" ? at?.port : ""}`;
      const browser = await chromium.launch({ args: FAKE_DEVICES });
      try {
        const tabs = await Promise.all(
          ["ana", "bia"].map(async (who) => {
            const tab = await browser.newPage();
            const token = await credential(alpha, "sound", who);
            await comeIn(tab, page, livekit.url, token);
            return tab;
          })
        );
        await Promise.all(
          tabs.map(async (tab) => {
            await waitFor(
              "the other's sound",
              async () => {
                const rate = await tab.evaluate(() => window.arriving());
                return rate > 1000;
              },
              60_000
            );
          })
        );
      } finally {
        await browser.close();
        site.close();
      }
      const closed = await voice(alpha, "DELETE", "/sound");
      expect(closed.status).toBe(204);
    }, 180_000);

    it("changes nothing that runs when run again with nothing new", async () => {
      const ids = async (): Promise<string> =>
        await docker(
          "inspect",
          "--format",
          "{{.Id}} {{.State.StartedAt}}",
          container(alpha, "livekit"),
          container(alpha, "voice")
        );
      const before = await ids();
      const { code, out } = await callsHost([alpha]);
      expect(shown(out)).toContain("already here");
      expect(code).toBe(0);
      await expect(ids()).resolves.toBe(before);
    }, 120_000);

    // The stand-in has no such program. The keys are made up, so nobody is
    // asked about them, and nothing here calls an agent.
    it.skipIf((process.env.CALLS_VOICE_IMAGE ?? "") === "")(
      "gives agents a program with no rights that LiveKit takes, and takes it away without touching LiveKit",
      async () => {
        const livekit = async (): Promise<string> =>
          await docker(
            "inspect",
            "--format",
            "{{.Id}} {{.State.StartedAt}}",
            container(alpha, "livekit")
          );
        const names = async (): Promise<string[]> => {
          const project = `label=com.docker.compose.project=${projectOf(alpha)}`;
          const format = ["--format", "{{.Names}}"];
          const all = await docker(
            "ps",
            "--all",
            "--filter",
            project,
            ...format
          );
          return all.split("\n").toSorted();
        };
        const before = await livekit();
        const without = popos(alpha);
        expect(without.TUCANO_VOICE_BRIDGE_TOKEN).toBeUndefined();
        const alone = [container(alpha, "livekit"), container(alpha, "voice")];
        await expect(names()).resolves.toStrictEqual(alone);

        const files = filesOf(root, alpha);
        const keys = {
          deepgram: randomBytes(20).toString("hex"),
          elevenlabs: `sk_${randomBytes(24).toString("hex")}`,
        };
        writeFileSync(
          files.agents,
          `POPOS_CALLS_DEEPGRAM_KEY=${keys.deepgram}\nPOPOS_CALLS_ELEVENLABS_KEY=${keys.elevenlabs}\n`,
          { mode: 0o600 }
        );
        const tried: object[] = [];
        const heard: string[] = [];
        // Nothing answers at a name that ends in .invalid.
        const spoken = ["--agents", "https://popos.invalid", "--root", root];
        await makeCalls(parseOptions([alpha, ...spoken]), {
          docker: dockerUntil(AbortSignal.timeout(240_000)),
          say: (line) => {
            heard.push(line);
          },
          tryKeys: async (given) => {
            tried.push(given);
            await Promise.resolve();
          },
        });
        expect(tried).toStrictEqual([keys]);
        expect(heard.at(-1)).toContain("doesn't take its token");
        const bridge = popos(alpha).TUCANO_VOICE_BRIDGE_TOKEN ?? "";
        expect(bridge).toMatch(/^[0-9a-f]{64}$/u);
        const agents = container(alpha, "agents");
        await expect(names()).resolves.toStrictEqual([agents, ...alone]);
        // Healthy is what its port 8081 says once LiveKit has it.
        await expect(
          docker(
            "inspect",
            "--format",
            "{{.State.Health.Status}} {{.RestartCount}} {{.Config.User}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}} {{json .HostConfig.Tmpfs}} {{json .HostConfig.PortBindings}}",
            agents
          )
        ).resolves.toBe(
          'healthy 0 57880:57880 true [ALL] [no-new-privileges:true] {"/tmp":"size=64m,mode=1777"} {}'
        );
        await expect(logs(agents)).resolves.toContain("registered worker");
        await expect(livekit()).resolves.toBe(before);

        const { code, out } = await callsHost([alpha, "--agents", "none"]);
        expect(shown(out)).toContain("a room was made and closed");
        expect(code).toBe(0);
        await expect(names()).resolves.toStrictEqual(alone);
        await expect(livekit()).resolves.toBe(before);
        expect(popos(alpha)).toStrictEqual(without);
        const everything = said + heard.join("\n");
        for (const secret of [bridge, keys.deepgram, keys.elevenlabs]) {
          expect(everything).not.toContain(secret);
        }
        said += heard.join("\n");
      },
      400_000
    );

    it("never said a secret", () => {
      const secrets = [alpha, beta].flatMap((slug) =>
        Object.values(secretsOf(slug))
      );
      expect(secrets).toHaveLength(6);
      expect(secrets.filter((secret) => said.includes(secret))).toStrictEqual(
        []
      );
    });
  }
);
