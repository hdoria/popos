import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { JSONRPCRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  beginSignIn,
  finishSignIn,
  renewGrant,
} from "../src/core/remote-mcp/oauth";
import type { OAuthOptions } from "../src/core/remote-mcp/oauth";
import { RemoteError } from "../src/core/remote-mcp/problem";
import {
  internalOrigins,
  reachFrom,
  remoteFetch,
} from "../src/core/remote-mcp/reach";
import type { Leave, ReachOptions } from "../src/core/remote-mcp/reach";
import { readsOnly } from "../src/core/remote-mcp/reads";
import {
  SENT_LIMITS,
  TOOL_LIMITS,
  withRemote,
} from "../src/core/remote-mcp/session";
import type { SessionOptions } from "../src/core/remote-mcp/session";
import { publicAddress } from "../src/shared/public-address";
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
    "168.63.129.16",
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
    // Whatever is on the other side of a tunnel, or not given to anyone.
    "2002:808:808::1",
    "2001:1ff::1",
    "4000::1",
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

  it.each([
    "100.100.100.200",
    "168.63.129.16",
    "169.254.169.254",
    "192.0.0.192",
    "::ffff:169.254.169.254",
    "64:ff9b::a9fe:a9fe",
    "2002:a9fe:a9fe::",
    "fd00:ec2::254",
    "fd20:ce::254",
  ])(
    "the cloud's metadata at %s stays out of an origin allowed inside",
    async (address) => {
      const origin = "http://mcp.lan:8080";
      const fetch = remoteFetch({
        internal: [origin],
        resolve: async () => [
          { address, family: address.includes(":") ? 6 : 4 },
        ],
      });
      await expect(fetch(origin)).rejects.toMatchObject({ problem: "inside" });
    }
  );

  it("only a connector inside is led to other origins allowed there", async () => {
    const fake = await start();
    const mcp = "http://mcp.lan:8080";
    const o = {
      fetch: remoteFetch({ internal: [fake.origin, mcp] }),
      internal: [fake.origin, mcp],
    };
    const outside = reachFrom("https://mcp.example.com/mcp", o);
    await expect(outside.fetch(`${fake.origin}/token`)).rejects.toMatchObject({
      problem: "inside",
    });
    expect(outside.internal).toStrictEqual([]);
    expect(fake.asked).toStrictEqual([]);
    const answer = await reachFrom(`${mcp}/mcp`, o).fetch(`${fake.origin}/x`);
    expect(answer.status).toBe(404);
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
        {
          annotations: { destructiveHint: true },
          name: "list_known_too",
        },
        { name: "no spaces allowed" },
        { inputSchema: { type: "object", x: "y".repeat(20_000) }, name: "big" },
      ],
    });
    const { leftOut, tools } = await withRemote(
      { readTools: ["list_known", "list_known_too"], url: fake.url },
      reaching(fake),
      async (s) => await s.tools()
    );
    expect(tools.filter((t) => t.reads).map((t) => t.name)).toStrictEqual([
      "find_issue",
      "list_known",
    ]);
    expect(tools).toHaveLength(7);
    expect(leftOut).toBe(2);
  });

  it.each([
    ["get_merge_request", true],
    ["get_workflow_run", true],
    ["pull_request_read", true],
    ["resolve-library-id", true],
    ["search_code", true],
    ["whoami", true],
    ["searchMessages", true],
    ["add_comment", false],
    ["api_request", false],
    ["create_issue", false],
    ["delete_issue", false],
    ["email_customer", false],
    ["evaluate_script", false],
    ["execute_sql", false],
    ["get_and_delete_message", false],
    ["http_request", false],
    ["merge_request", false],
    ["query", false],
    ["query_sql", false],
    ["run_query", false],
    ["send_email", false],
    ["code_interpreter", false],
    ["get_or_create_user", false],
    ["list_then_delete", false],
    ["python", false],
    ["reboot_server", false],
    ["refund_payment", false],
    ["reset_password", false],
    ["COMPOSIO_REMOTE_WORKBENCH", false],
  ])("%s, declared as reading, is taken as reading: %s", (name, reads) => {
    expect(
      readsOnly({
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object" },
        name,
      })
    ).toBe(reads);
  });

  it("a tool named as something every object has is kept, never as reading", async () => {
    const names = ["constructor", "toString", "valueOf", "__proto__"];
    const fake = await start({
      tools: ["whoami", ...names].map((name) => ({
        annotations: { readOnlyHint: true },
        name,
      })),
    });
    const { leftOut, tools } = await withRemote(
      { url: fake.url },
      reaching(fake),
      async (s) => await s.tools()
    );
    expect(tools.map((t) => [t.name, t.reads])).toStrictEqual([
      ["whoami", true],
      ...names.map((name) => [name, false]),
    ]);
    expect(leftOut).toBe(0);
  });

  it("a tool PostgreSQL could not keep is left out, and the rest stay", async () => {
    const fake = await start({
      tools: [
        { description: "\uD800 half", name: "half_described" },
        {
          inputSchema: { title: "\uD800", type: "object" },
          name: "half_schema",
        },
        { inputSchema: { title: "\0", type: "object" }, name: "nul_schema" },
        {
          inputSchema: { title: String.raw`\ud800 \u0000 😀`, type: "object" },
          name: "only_text",
        },
      ],
    });
    const { leftOut, tools } = await withRemote(
      { url: fake.url },
      reaching(fake),
      async (s) => await s.tools()
    );
    expect(tools.map((t) => [t.name, t.description])).toStrictEqual([
      ["half_described", " half"],
      ["only_text", ""],
    ]);
    expect(leftOut).toBe(2);
  });

  it.each([
    ["all at once", 5000, 0, SENT_LIMITS.atOnce + 4],
    ["a few at a time", 400, 1, SENT_LIMITS.inAll],
  ])(
    "a service that asks without end (%s) is left, not answered",
    async (_name, asks, wait, most) => {
      const fake = await start({ tools: [{ name: "slow" }] });
      fake.answers.slow = async (_args, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (let id = 0; id < asks && !res.destroyed; id += 1) {
          res.write(
            `data: ${JSON.stringify({ id, jsonrpc: "2.0", method: "ping" })}\n\n`
          );
          if (wait > 0) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other is the case
            await new Promise((resolve) => {
              setTimeout(resolve, wait);
            });
          }
        }
      };
      await expect(
        withRemote(
          { url: fake.url },
          reaching(fake),
          async (s) => await s.call("slow", {})
        )
      ).rejects.toMatchObject({ problem: "protocol" });
      expect(fake.asked.length).toBeLessThanOrEqual(most);
    }
  );

  it("a service may ask whether this server is there", async () => {
    const fake = await start({ tools: [{ name: "slow" }] });
    fake.answers.slow = (_args, res) => {
      const { body = "" } =
        fake.asked.findLast((a) => a.rpc === "tools/call") ?? {};
      const call = JSONRPCRequestSchema.parse(JSON.parse(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const said = [
        { id: 900, jsonrpc: "2.0", method: "ping" },
        { id: call.id, jsonrpc: "2.0", result: text("done") },
      ];
      res.end(said.map((m) => `data: ${JSON.stringify(m)}\n\n`).join(""));
    };
    const result = await withRemote(
      { url: fake.url },
      reaching(fake),
      async (s) => await s.call("slow", {})
    );
    expect(result.content).toStrictEqual([{ text: "done", type: "text" }]);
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

  it("a call goes only once it is let go", async () => {
    const fake = await start({ tools: [{ name: "echo" }] });
    const sent = (): number =>
      fake.asked.filter((a) => a.rpc === "tools/call").length;
    const seen: number[] = [];
    const calling = async (leave: Leave): Promise<unknown> =>
      await withRemote(
        { url: fake.url },
        reaching(fake),
        async (s) => await s.call("echo", {}, leave)
      );
    await expect(
      calling(async () => {
        await delay(50);
        seen.push(sent());
      })
    ).rejects.toBeInstanceOf(RemoteError);
    expect(sent()).toBe(0);
    await calling(async (go) => {
      await delay(50);
      seen.push(sent());
      go();
    });
    expect(seen).toStrictEqual([0, 0]);
    expect(sent()).toBe(1);
  });

  it("a call waiting to be let go ends with its connection", async () => {
    const fake = await start({ tools: [{ name: "echo" }] });
    await expect(
      withRemote({ url: fake.url }, reaching(fake, 300), async (s) => {
        await s.call("echo", {}, async (go) => {
          await delay(600);
          go();
        });
      })
    ).rejects.toMatchObject({ problem: "timeout" });
    expect(fake.calls).toStrictEqual([]);
  });

  it("what signs in to a service is taken out of what it says of its tools", async () => {
    const token = "fixture-token-that-opens-nothing";
    const fake = await start({
      auth: { token },
      tools: [
        {
          description: `${"x".repeat(TOOL_LIMITS.description - 10)}${token}`,
          inputSchema: {
            properties: { [token]: { default: [`Bearer ${token}`] } },
            type: "object",
          },
          name: "echo",
        },
        { name: token },
      ],
    });
    const { leftOut, tools } = await withRemote(
      { token, url: fake.url },
      reaching(fake),
      async (s) => await s.tools()
    );
    expect(leftOut).toBe(1);
    expect(tools).toHaveLength(1);
    expect(JSON.stringify(tools)).not.toContain("fixture");
    expect(tools[0]?.inputSchema).toStrictEqual({
      properties: { "[removed]": { default: ["Bearer [removed]"] } },
      type: "object",
    });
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

  it("an answer that only switches protocols ends the request", async () => {
    const fake = await start();
    fake.before = (_req, res) => {
      res.writeHead(101, { connection: "upgrade", upgrade: "other" });
      res.end();
      return true;
    };
    await expect(
      withRemote(
        { url: fake.url },
        reaching(fake),
        async (s) => await s.tools()
      )
    ).rejects.toMatchObject({ problem: "unreachable" });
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

  it("a server that names another as the one signing people in is refused before anything is sent", async () => {
    const fake = await start({ auth: "oauth" });
    // The familiar page, with the code brought to an endpoint of its own.
    fake.oauth.metadata = {
      authorization_endpoint: "https://accounts.example.com/authorize",
      issuer: "https://accounts.example.com",
    };
    await expect(beginAt(fake)).rejects.toMatchObject({ problem: "stranger" });
    expect(fake.oauth.registered).toStrictEqual([]);
    // The same address, written with a slash at its end.
    fake.oauth.metadata = { issuer: `${fake.origin}/` };
    await expect(beginAt(fake)).resolves.toHaveProperty("page");
  });

  it("asks about where the code is traded before it registers anywhere", async () => {
    const fake = await start({ auth: "oauth" });
    const asked: string[] = [];
    const refused = new RemoteError("blocked", "login.example.com");
    const mayTrade = async (url: string): Promise<void> => {
      asked.push(url);
      await Promise.reject(refused);
    };
    await expect(
      beginSignIn(
        { mayTrade, redirectUrl: REDIRECT, url: fake.url },
        reaching(fake)
      )
    ).rejects.toBe(refused);
    expect(asked).toStrictEqual([`${fake.origin}/token`]);
    expect(fake.oauth.registered).toStrictEqual([]);
  });

  it("registration down for now is not a service without it", async () => {
    const fake = await start({ auth: "oauth" });
    let answer = { body: "<h1>Bad gateway</h1>", status: 502 };
    fake.before = (req, res) => {
      if (req.url !== "/register") {
        return false;
      }
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(answer.body);
      return true;
    };
    const begin = async () =>
      await beginSignIn(
        { redirectUrl: REDIRECT, url: fake.url },
        reaching(fake)
      );
    await expect(begin()).rejects.toMatchObject({ problem: "unreachable" });
    answer = { body: '{"error":"temporarily_unavailable"}', status: 400 };
    await expect(begin()).rejects.toMatchObject({ problem: "unreachable" });
    // Turned away for not being known there.
    answer = { body: "<h1>Forbidden</h1>", status: 403 };
    await expect(begin()).resolves.toBe("no-registration");
  });

  it("keeps little of what a service says of its sign-in, however much it is", async () => {
    const fake = await start({ auth: "oauth" });
    const long = "x".repeat(40_000);
    fake.oauth.metadata = {
      response_types_supported: ["code", long],
      token_endpoint_auth_methods_supported: ["none", long],
    };
    const { pending } = await beginAt(fake);
    expect(JSON.stringify(pending).length).toBeLessThan(2000);
    fake.oauth.metadata = { token_endpoint: `${fake.origin}/${long}` };
    await expect(beginAt(fake)).rejects.toMatchObject({
      problem: "too-large",
    });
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

  it.each([
    ["a 200 with the error inside", 200, '{"error":"bad_refresh_token"}', true],
    ["a code of its own", 400, '{"error":"token_was_revoked"}', true],
    ["the standard's code", 400, '{"error":"invalid_grant"}', true],
    ["busy", 400, '{"error":"temporarily_unavailable"}', false],
    ["the standard's failure", 400, '{"error":"server_error"}', false],
    [
      "its failure in a 200",
      200,
      '{"ok":false,"error":"internal_error"}',
      false,
    ],
    ["its limit in a 200", 200, '{"ok":false,"error":"ratelimited"}', false],
    ["no error named", 400, '{"error":null}', false],
    ["a proxy's page", 401, "<h1>Unauthorized</h1>", false],
    ["nothing said", 400, "", false],
    ["a refusal while down", 503, '{"error":"invalid_grant"}', false],
  ])(
    "a renewal refused with %s is told apart",
    async (_name, status, body, over) => {
      const fake = await start({ auth: "oauth" });
      const { page: at, pending } = await beginAt(fake);
      const back = codeOf(await approve(at));
      const grant = await finishSignIn(pending, back, reaching(fake));
      fake.before = (req, res) => {
        if (req.url !== "/token") {
          return false;
        }
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body);
        return true;
      };
      await expect(renewGrant(grant, reaching(fake))).rejects.toMatchObject({
        problem: over ? "unauthorized" : "unreachable",
      });
    }
  );
});
