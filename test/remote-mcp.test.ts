import { createServer } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  beginSignIn,
  finishSignIn,
  renewGrant,
} from "../src/core/remote-mcp/oauth";
import type { OAuthOptions } from "../src/core/remote-mcp/oauth";
import {
  internalOrigins,
  publicAddress,
  remoteFetch,
} from "../src/core/remote-mcp/reach";
import type { ReachOptions } from "../src/core/remote-mcp/reach";
import { TOOL_LIMITS, withRemote } from "../src/core/remote-mcp/session";
import type { SessionOptions } from "../src/core/remote-mcp/session";
import { fakeRemote, originOf, text } from "./helpers/fake-remote-mcp";
import type { FakeAnswer, FakeRemote } from "./helpers/fake-remote-mcp";

const REDIRECT = "https://team.example.com/connectors/callback";
const running: FakeRemote[] = [];

const start = async (
  o?: Parameters<typeof fakeRemote>[0]
): Promise<FakeRemote> => {
  const fake = await fakeRemote(o);
  running.push(fake);
  return fake;
};
const reaching = (
  fake: FakeRemote,
  ms = 5000,
  more: ReachOptions = {}
): SessionOptions & OAuthOptions => ({
  fetch: remoteFetch({ internal: [fake.origin], ...more }),
  internal: [fake.origin],
  name: "Acme Team",
  signal: AbortSignal.timeout(ms),
});

afterEach(async () => {
  await Promise.all(
    running.splice(0).map(async (f) => {
      await f.close();
    })
  );
});

describe("reaching a connector's address", () => {
  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.100.100.200",
    "127.0.0.1",
    "169.254.169.254",
    "172.17.0.1",
    "172.31.255.255",
    "192.0.2.1",
    "192.168.1.1",
    "203.0.113.9",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "64:ff9b::7f00:1",
    "2001:db8::1",
    "2002:7f00:1::",
    "fc00::1",
    "fd00:ec2::254",
    "fe80::1",
    "ff02::1",
    "not an address",
  ])("%s is not public", (ip) => {
    expect(publicAddress(ip)).toBeFalsy();
  });

  it.each(["1.1.1.1", "140.82.112.3", "2606:4700:4700::1111"])(
    "%s is public",
    (ip) => {
      expect(publicAddress(ip)).toBeTruthy();
    }
  );

  it.each([
    ["https://127.0.0.1/mcp", "inside"],
    ["https://[::1]/mcp", "inside"],
    ["https://2130706433/mcp", "inside"],
    ["https://0x7f.1/mcp", "inside"],
    ["https://169.254.169.254/latest/meta-data", "inside"],
    ["https://localhost/mcp", "inside"],
    ["http://1.1.1.1/mcp", "insecure"],
    ["ftp://1.1.1.1/mcp", "insecure"],
    ["https://user:secret@1.1.1.1/mcp", "insecure"],
  ])("%s is refused as %s", async (url, problem) => {
    await expect(remoteFetch()(url)).rejects.toMatchObject({ problem });
  });

  it("a name is refused when any of its addresses is inside", async () => {
    const fetch = remoteFetch({
      resolve: async () => [
        { address: "1.1.1.1", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ],
    });
    await expect(fetch("https://mcp.example.com/")).rejects.toMatchObject({
      problem: "inside",
    });
  });

  it("the connection goes to the address checked, looked up once", async () => {
    const fake = await start();
    const { port } = new URL(fake.origin);
    const origin = `http://mcp.example.test:${port}`;
    const resolve = vi
      .fn<() => Promise<{ address: string; family: number }[]>>()
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }])
      .mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);
    const fetch = remoteFetch({ internal: [origin], resolve });
    const answer = await fetch(
      `${origin}/.well-known/oauth-protected-resource`
    );
    expect(answer.status).toBe(200);
    expect(resolve).toHaveBeenCalledOnce();
    // The name now points at the cloud's metadata: refused even for an origin
    // the operator allows.
    await expect(fetch(`${origin}/`)).rejects.toMatchObject({
      problem: "inside",
    });
  });

  it("a redirect to another origin is not followed, nor given the token", async () => {
    const other = await start();
    const fake = await start({ auth: { token: "fake-token-1" } });
    fake.before = (_req, res) => {
      res.writeHead(307, { location: other.url });
      res.end();
      return true;
    };
    const o = reaching(fake, 5000, { internal: [fake.origin, other.origin] });
    await expect(
      withRemote(
        { token: "fake-token-1", url: fake.url },
        o,
        async (s) => await s.tools()
      )
    ).rejects.toMatchObject({ problem: "protocol" });
    expect(other.asked).toStrictEqual([]);
  });

  it("a redirect in the same origin is checked again", async () => {
    const fake = await start({ tools: [{ name: "find" }] });
    const { port } = new URL(fake.origin);
    const origin = `http://mcp.example.test:${port}`;
    fake.before = (req, res) => {
      if (req.url === "/old") {
        res.writeHead(307, { location: "/mcp" });
        res.end();
      }
      return req.url === "/old";
    };
    const addresses = ["127.0.0.1", "169.254.169.254"];
    const resolve = async (): Promise<
      { address: string; family: number }[]
    > => [{ address: addresses.shift() ?? "169.254.169.254", family: 4 }];
    const o = reaching(fake, 5000, { internal: [origin], resolve });
    await expect(
      withRemote({ url: `${origin}/old` }, o, async (s) => await s.tools())
    ).rejects.toMatchObject({ problem: "inside" });
  });

  it("only whole origins can be allowed on the inside", () => {
    expect(
      internalOrigins(" http://mcp.lan:8080, https://tools.example.internal ")
    ).toStrictEqual(["http://mcp.lan:8080", "https://tools.example.internal"]);
    expect(internalOrigins(undefined)).toStrictEqual([]);
    for (const wrong of ["mcp.lan", "http://mcp.lan/path", "ftp://mcp.lan"]) {
      expect(() => internalOrigins(wrong)).toThrow(
        /TUCANO_CONNECTOR_INTERNAL_ORIGINS/u
      );
    }
  });
});

describe("a session with a connector", () => {
  it("a tool reads only on a clear sign", async () => {
    const fake = await start({
      tools: [
        { annotations: { readOnlyHint: true }, name: "find_issue" },
        { name: "get_issue" },
        { name: "list_known" },
        {
          annotations: { destructiveHint: true, readOnlyHint: true },
          name: "a",
        },
        {
          annotations: { readOnlyHint: true },
          name: "COMPOSIO_MULTI_EXECUTE_TOOL",
        },
        {
          _meta: { "tucano/floor": "write" },
          annotations: { readOnlyHint: true },
          name: "b",
        },
        { name: "no spaces allowed" },
        { inputSchema: { type: "object", x: "y".repeat(20_000) }, name: "big" },
      ],
    });
    const { leftOut, tools } = await withRemote(
      { readTools: ["list_known"], url: fake.url },
      reaching(fake),
      async (s) => await s.tools()
    );
    expect(tools.filter((t) => t.reads).map((t) => t.name)).toStrictEqual([
      "find_issue",
      "list_known",
    ]);
    expect(tools).toHaveLength(6);
    expect(leftOut).toBe(2);
  });

  it("a service whose list never ends is kept as far as it was read, and says so", async () => {
    const fake = await start({ tools: [{ name: "echo" }] });
    fake.nextCursor = "more";
    const { leftOut } = await withRemote(
      { url: fake.url },
      reaching(fake),
      async (s) => await s.tools()
    );
    const pages = fake.asked.filter((a) => a.rpc === "tools/list");
    expect(pages).toHaveLength(TOOL_LIMITS.pages);
    // The same tool on each page after the first, and what was not read.
    expect(leftOut).toBe(TOOL_LIMITS.pages);
  });

  it.each([false, true])("a call answers (stream: %s)", async (stream) => {
    const fake = await start({ stream, tools: [{ name: "echo" }] });
    fake.answers.echo = ({ say }) => text(String(say));
    const result = await withRemote(
      { url: fake.url },
      reaching(fake),
      async (s) => await s.call("echo", { say: "olá" })
    );
    expect(result.content).toStrictEqual([{ text: "olá", type: "text" }]);
    expect(fake.calls).toStrictEqual([{ args: { say: "olá" }, name: "echo" }]);
  });

  const lost: [string, string, FakeAnswer][] = [
    [
      "no answer in time",
      "timeout",
      () => {
        // It never answers.
      },
    ],
    [
      "a dropped connection",
      "unreachable",
      (_args, res) => {
        res.destroy();
      },
    ],
    [
      "a stream that ends with no answer",
      "unreachable",
      (_args, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end();
      },
    ],
    ["an answer past the limit", "too-large", () => text("x".repeat(5e6))],
  ];

  it.each(lost)(
    "%s is told as %s, and the call is not repeated",
    async (_name, problem, answer) => {
      const fake = await start({ tools: [{ name: "slow" }] });
      fake.answers.slow = answer;
      await expect(
        withRemote(
          { url: fake.url },
          reaching(fake, 700),
          async (s) => await s.call("slow", {})
        )
      ).rejects.toMatchObject({ problem });
      expect(fake.calls).toHaveLength(1);
    }
  );

  it("a stream past the limit is told as too large", async () => {
    const fake = await start({ stream: true, tools: [{ name: "big" }] });
    fake.answers.big = () => text("x".repeat(5_000_000));
    await expect(
      withRemote(
        { url: fake.url },
        reaching(fake),
        async (s) => await s.call("big", {})
      )
    ).rejects.toMatchObject({ problem: "too-large" });
  });

  it("a compressed answer is refused", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-encoding": "gzip" });
      res.end("xx");
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => {
      server.once("listening", resolve);
    });
    const origin = originOf(server);
    await expect(
      remoteFetch({ internal: [origin] })(origin)
    ).rejects.toMatchObject({ problem: "too-large" });
    server.close();
  });

  it("the service's own words stay out of the error", async () => {
    const fake = await start({ auth: { token: "right" } });
    const failure = await withRemote(
      { token: "fake-wrong-token", url: fake.url },
      reaching(fake),
      async (s) => await s.tools()
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ problem: "unauthorized" });
    expect(String(failure)).toBe("RemoteError: unauthorized");
    expect(failure).not.toHaveProperty("cause");
  });
});

const approve = async (at: string): Promise<URL> => {
  const res = await fetch(at, { redirect: "manual" });
  return new URL(res.headers.get("location") ?? "");
};
const codeOf = (back: URL): { code: string; iss: string } => ({
  code: back.searchParams.get("code") ?? "",
  iss: back.searchParams.get("iss") ?? "",
});
const beginAt = async (
  fake: FakeRemote,
  more: { app?: { clientId: string; clientSecret: string } } = {}
) => {
  const begun = await beginSignIn(
    { redirectUrl: REDIRECT, url: fake.url, ...more },
    reaching(fake)
  );
  if (begun === "no-registration") {
    throw new Error("not registered");
  }
  return begun;
};

describe("signing in to a connector", () => {
  it("registers, signs in with PKCE for that service, and renews", async () => {
    const fake = await start({ auth: "oauth", tools: [{ name: "find" }] });
    fake.oauth.accessSeconds = 3600;
    const begun = await beginAt(fake);
    const asked = new URL(begun.page).searchParams;
    expect(asked.get("code_challenge_method")).toBe("S256");
    expect(asked.get("resource")).toBe(fake.url);
    expect(asked.get("scope")).toBe("read write");
    expect(asked.get("state")).toBe(begun.pending.state);
    expect(fake.oauth.registered).toMatchObject([
      { client_name: "Acme Team", redirect_uris: [REDIRECT] },
    ]);
    const back = await approve(begun.page);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    const grant = await finishSignIn(
      begun.pending,
      codeOf(back),
      reaching(fake)
    );
    expect(grant.tokens.expiresAt).toBeGreaterThan(Date.now() + 3_500_000);
    const list = await withRemote(
      { token: grant.tokens.access, url: fake.url },
      reaching(fake),
      async (s) => await s.tools()
    );
    expect(list.tools).toHaveLength(1);
    const renewed = await renewGrant(grant, reaching(fake));
    expect(renewed.tokens.access).not.toBe(grant.tokens.access);
    // The old one was spent.
    await expect(renewGrant(grant, reaching(fake))).rejects.toMatchObject({
      problem: "unauthorized",
    });
  });

  it("a code from another issuer is refused before it is traded", async () => {
    const fake = await start({ auth: "oauth" });
    const { page: at, pending } = await beginAt(fake);
    const { code } = codeOf(await approve(at));
    await expect(
      finishSignIn(
        pending,
        { code, iss: "https://evil.example.com" },
        reaching(fake)
      )
    ).rejects.toMatchObject({ problem: "unauthorized" });
    await expect(
      finishSignIn(pending, { code }, reaching(fake))
    ).rejects.toMatchObject({ problem: "unauthorized" });
    expect(fake.asked.filter((a) => a.path === "/token")).toStrictEqual([]);
  });

  it("without registration, only the company's own app signs in", async () => {
    const fake = await start({ auth: "oauth" });
    fake.oauth.app = { id: "own-app", secret: "own-secret" };
    await expect(
      beginSignIn({ redirectUrl: REDIRECT, url: fake.url }, reaching(fake))
    ).resolves.toBe("no-registration");
    const { page: at, pending } = await beginAt(fake, {
      app: { clientId: "own-app", clientSecret: "own-secret" },
    });
    expect(at).not.toContain("own-secret");
    const grant = await finishSignIn(
      pending,
      codeOf(await approve(at)),
      reaching(fake)
    );
    expect(grant.tokens.access).toContain("fake-access");
  });

  it.each([
    ["the page is not https", { authorization_endpoint: "http://a.test/x" }],
    ["PKCE is not offered", { code_challenge_methods_supported: ["plain"] }],
    [
      "registering leads inside",
      { registration_endpoint: "https://10.0.0.1/" },
    ],
  ])("refuses when %s", async (_name, metadata) => {
    const fake = await start({ auth: "oauth" });
    fake.oauth.metadata = metadata;
    await expect(beginAt(fake)).rejects.toThrow(/./u);
  });

  it("a token endpoint that is down leaves the sign-in to try again", async () => {
    const fake = await start({ auth: "oauth" });
    const { page: at, pending } = await beginAt(fake);
    const grant = await finishSignIn(
      pending,
      codeOf(await approve(at)),
      reaching(fake)
    );
    fake.oauth.tokenAnswer = { body: { error: "server_error" }, status: 503 };
    await expect(renewGrant(grant, reaching(fake))).rejects.toMatchObject({
      problem: "unreachable",
    });
  });
});
