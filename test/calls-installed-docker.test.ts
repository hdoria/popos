// A company with calls as an operator installs it: PopOS by ops/new-client.ts,
// the media by ops/calls-host.ts, one joined to the other as docs/calls-host.md
// says, and a call in a browser through the HTTPS proxy, whose WebSocket under
// /calls/ is the only way in (docs/adr/0015-porta-da-reuniao.md). It runs on
// Linux alone, where the host has the address that containers reach it by. Needs
// Docker and Chromium, and runs only with CALLS_HOST_PROOF=1. It takes away what
// it made, by exact name.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { IncomingMessage } from "node:http";
import { get } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";

import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { filesOf, projectOf } from "../ops/calls-host";
import { FAKE_DEVICES } from "./helpers/call-media";
import {
  container,
  docker,
  logs,
  quiet,
  voiceImage,
  worked,
} from "./helpers/calls-host";
import { skipFirstSetup } from "./helpers/first-setup";
import { freePort } from "./helpers/postgres-proof";

const DOMAIN = "calls.example.test";

// What the proxy answers whoever opens this signalling with these headers.
const knock = async (
  address: string,
  headers: Record<string, string>
): Promise<number | undefined> => {
  const { pathname, port, search } = new URL(address);
  const asked = get({
    headers: {
      connection: "Upgrade",
      host: `${DOMAIN}:${port}`,
      "sec-websocket-key": randomBytes(16).toString("base64"),
      "sec-websocket-version": "13",
      upgrade: "websocket",
      ...headers,
    },
    host: "127.0.0.1",
    path: `${pathname}${search}`,
    port,
    // The proxy's own certificate, for a domain no DNS knows.
    rejectUnauthorized: false,
    servername: DOMAIN,
    timeout: 10_000,
  });
  asked.on("timeout", () => {
    asked.destroy(new Error("No answer in 10 s"));
  });
  try {
    const said: unknown[] = await Promise.race([
      once(asked, "response"),
      once(asked, "upgrade"),
    ]);
    const [answer] = said;
    return answer instanceof IncomingMessage ? answer.statusCode : undefined;
  } finally {
    asked.destroy();
  }
};

describe.skipIf(
  process.env.CALLS_HOST_PROOF !== "1" || process.platform !== "linux"
)("calls in an installation", () => {
  const tag = randomBytes(4).toString("hex");
  const slug = `proof-${tag}`;
  const proxy = `popos-proof-proxy-${tag}`;
  let base = "";
  let root = "";
  let calls = "";
  let httpsPort = 0;
  let voice: Awaited<ReturnType<typeof voiceImage>> | undefined;
  let browser: Browser | undefined;
  let page: Page;
  // Every signalling connection the page has opened, by its address.
  const opened: string[] = [];
  let image = "";

  const newClient = async (...args: string[]): Promise<string> =>
    await worked("new-client", [slug, ...args, "--root", root]);
  const stage = () =>
    page.getByRole("region", { name: "A reunião em que você está" });
  const button = (name: string) =>
    page.getByRole("button", { exact: true, name });
  // Who LiveKit has media with, as it says.
  const active = async (): Promise<string[]> => {
    const log = await logs(container(slug, "livekit"));
    return log
      .split("\n")
      .filter((line) => line.includes("participant active"));
  };

  beforeAll(async () => {
    base = mkdtempSync(path.join(tmpdir(), "popos-calls-installed-"));
    root = path.join(base, "installations");
    calls = path.join(base, "calls");
    const brand = path.join(base, "brand");
    mkdirSync(brand);
    writeFileSync(
      path.join(brand, "brand.json"),
      JSON.stringify({ name: "Pomar" })
    );
    chmodSync(base, 0o755);
    chmodSync(brand, 0o755);
    chmodSync(path.join(brand, "brand.json"), 0o644);
    httpsPort = await freePort();
    mkdirSync(path.join(root, "_proxy"), { mode: 0o700, recursive: true });
    writeFileSync(
      path.join(root, "_proxy", "settings.env"),
      `POPOS_PROXY=${proxy}\nPOPOS_HTTP_PORT=127.0.0.1:${await freePort()}\nPOPOS_HTTPS_PORT=127.0.0.1:${httpsPort}\n`
    );
    voice = await voiceImage(tag, path.join(base, "voice"));
    const out = await newClient(
      "--domain",
      DOMAIN,
      "--brand",
      brand,
      "--tls",
      "internal",
      "--owner",
      "Ana Prado"
    );
    image = /image\s+(?<ref>\S+) \(built/u.exec(out)?.groups?.ref ?? "";
  }, 1_200_000);

  afterAll(async () => {
    await browser?.close();
    await quiet(
      "rm",
      "--force",
      container(slug, "livekit"),
      container(slug, "voice"),
      `popos-${slug}-server-1`,
      `popos-${slug}-database-1`,
      `${proxy}-caddy-1`
    );
    await quiet(
      "network",
      "rm",
      "--force",
      `${projectOf(slug)}_calls`,
      `popos-${slug}_database`,
      `popos-${slug}_proxy`,
      proxy
    );
    await quiet(
      "volume",
      "rm",
      "--force",
      ...["database", "state", "revocations"].map((v) => `popos-${slug}-${v}`),
      `${proxy}_data`,
      `${proxy}_config`
    );
    await voice?.drop?.();
    if (image !== "") {
      await quiet("image", "rm", image);
    }
    if (base !== "") {
      rmSync(base, { force: true, recursive: true });
    }
  }, 180_000);

  it("has them once the operator joins the two, and not before", async () => {
    const pair = await docker(
      "exec",
      `popos-${slug}-server-1`,
      "node",
      "out/main/server.js",
      "pair"
    );
    const link = pair.split("\n").find((line) => line.startsWith("https://"));
    browser = await chromium.launch({
      args: [...FAKE_DEVICES, `--host-resolver-rules=MAP ${DOMAIN} 127.0.0.1`],
    });
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      locale: "pt-BR",
      permissions: ["camera", "microphone"],
      serviceWorkers: "block",
    });
    page = await context.newPage();
    page.on("websocket", (socket) => {
      opened.push(socket.url());
    });
    await page.goto(link ?? "");
    await page.locator('form[action="./pair"] button').click();
    await skipFirstSetup(page);
    await page.getByText("geral", { exact: true }).first().click();
    await page.locator(".conversation .topbar__name").waitFor();
    await expect(button("Reunião").count()).resolves.toBe(0);

    // An address of this host that PopOS's container reaches. The one of Docker's
    // own bridge is of no use: with nobody on it, the bridge is down.
    const gateway = await docker(
      "network",
      "inspect",
      `popos-${slug}_proxy`,
      "--format",
      "{{(index .IPAM.Config 0).Gateway}}"
    );
    const files = filesOf(calls, slug);
    mkdirSync(files.dir, { mode: 0o700, recursive: true });
    const ports = await Promise.all(
      ["SIGNAL", "TCP", "UDP", "VOICE"].map(
        async (name) => `POPOS_CALLS_${name}_PORT=${await freePort()}\n`
      )
    );
    writeFileSync(files.settings, ports.join(""), { mode: 0o600 });
    await worked("calls-host", [
      slug,
      "--behind-cloud-firewall",
      "--private-ip",
      gateway,
      "--public-ip",
      "127.0.0.1",
      "--voice-image",
      voice?.ref ?? "",
      "--root",
      calls,
    ]);
    appendFileSync(
      path.join(root, slug, "server.env"),
      readFileSync(files.popos, "utf-8"),
      { mode: 0o600 }
    );
    await newClient();
    await page.reload();
    await button("Reunião").waitFor();
  }, 600_000);

  it("carries a call's signalling through the HTTPS proxy, and its media around it", async () => {
    await button("Reunião").click();
    await page
      .getByRole("dialog")
      .getByRole("button", { exact: true, name: "Iniciar" })
      .click();
    await stage().waitFor();
    // LiveKit says so once sound or picture has a way through.
    await expect
      .poll(active, { interval: 500, timeout: 60_000 })
      .toHaveLength(1);
    expect(opened).toHaveLength(1);
  }, 120_000);

  // Every run of new-client for any company of the host reloads the proxy, and
  // that closes the WebSockets it carries.
  it("keeps the call when the proxy takes another site", async () => {
    const sites = path.join(root, "_proxy", "conf", "sites");
    writeFileSync(
      path.join(sites, `proof-${tag}-other.caddy`),
      "other.example.test {\n\ttls internal\n\trespond 204\n}\n",
      { mode: 0o644 }
    );
    await docker(
      "exec",
      `${proxy}-caddy-1`,
      "caddy",
      "reload",
      "--config",
      "/etc/caddy/Caddyfile"
    );
    await expect
      .poll(() => opened.length, { timeout: 20_000 })
      .toBeGreaterThan(1);
    // Longer than LiveKit waits for whoever lost the signalling.
    await page.waitForTimeout(20_000);
    await expect(stage().count()).resolves.toBe(1);
    await expect(stage().getByText("Reconectando…").count()).resolves.toBe(0);
    // The same media all along: it would say so of another.
    await expect(active()).resolves.toHaveLength(1);
  }, 60_000);

  it("lets nobody else through the proxy into that call", async () => {
    const address = opened.at(-1) ?? "";
    const origin = new URL(address).origin.replace(/^wss/u, "https");
    const cookies = await page.context().cookies();
    const cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    await expect(knock(address, { origin })).resolves.toBe(403);
    await expect(
      knock(address, { cookie, origin: "https://evil.example" })
    ).resolves.toBe(403);
    await expect(knock(address, { cookie, origin })).resolves.toBe(101);
    const left = page.waitForResponse((answer) => {
      const asked = answer.request().postData() ?? "";
      return asked.includes('"leaveCall"');
    });
    await button("Sair da reunião").click();
    await left;
    // With the same session, from the moment the server says they left. The proxy
    // answers 502 when the server closes the connection as the call ends.
    expect([403, 502]).toContain(await knock(address, { cookie, origin }));
    await stage().waitFor({ state: "detached" });
  }, 60_000);
});
