// The company's account, spoken with a provider of the tests' own
// (src/core/oidc/provider.ts): what it is asked, and every way what it says is
// turned down.
import { generateKeyPairSync } from "node:crypto";
import type { ServerResponse } from "node:http";

import { SignJWT, UnsecuredJWT } from "jose";
import type { JWTPayload } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { OidcProviders, typedIssuer } from "../src/core/oidc/provider";
import type { CompanyClient, Departure } from "../src/core/oidc/provider";
import { remoteFetch } from "../src/core/remote-mcp/reach";
import { FakeOidc } from "./helpers/fake-oidc";

const REDIRECT = "https://popos.example.com/sign-in/company/callback";
const LATER = 11 * 60_000;

let provider: FakeOidc;
let providers: OidcProviders;
let now = 0;

const open = (
  o: { internal?: string[]; timeoutMs?: number } = {}
): OidcProviders => {
  const internal = o.internal ?? [provider.issuer];
  return new OidcProviders({
    fetch: remoteFetch({ internal, maxBytes: 100_000 }),
    internal,
    now: () => now,
    timeoutMs: o.timeoutMs ?? 5000,
  });
};

const client = (over: Partial<CompanyClient> = {}): CompanyClient => ({
  clientId: provider.clientId,
  ...(provider.clientSecret === undefined
    ? {}
    : { clientSecret: provider.clientSecret }),
  issuer: provider.issuer,
  ...over,
});

interface Trip {
  client?: Partial<CompanyClient>;
  code?: string | null;
  departure?: Partial<Departure>;
  issuer?: string;
}

// A whole way there and back, with what the test changes on the way.
const come = async (o: Trip = {}) => {
  const asked = await providers.pageFor(client(o.client), REDIRECT);
  const back = await FakeOidc.visit(asked.url);
  expect(back.searchParams.get("state")).toBe(asked.departure.state);
  return await providers.whoCame(client(o.client), {
    code: o.code === undefined ? back.searchParams.get("code") : o.code,
    departure: { ...asked.departure, ...o.departure },
    issuer: o.issuer ?? null,
    redirectUri: REDIRECT,
  });
};

beforeEach(async () => {
  now = Date.now();
  provider = await FakeOidc.start();
  providers = open();
});
afterEach(async () => {
  await provider.stop();
});

describe("the address of a provider", () => {
  it("is read as people paste it", () => {
    expect(typedIssuer(" https://id.example.com/ ")).toBe(
      "https://id.example.com"
    );
    expect(
      typedIssuer(
        "https://id.example.com/t/v2.0/.well-known/openid-configuration"
      )
    ).toBe("https://id.example.com/t/v2.0");
  });

  it.each([
    "",
    "id.example.com",
    "ftp://id.example.com",
    "https://a:b@id.example.com",
    "https://id.example.com/?tenant=1",
    "https://id.example.com/#x",
    `https://id.example.com/${"a".repeat(500)}`,
    7,
  ])("isn't %s", (wrong) => {
    expect(typedIssuer(wrong)).toBeUndefined();
  });
});

describe("who came", () => {
  it("is the account the provider vouches for", async () => {
    await expect(come()).resolves.toStrictEqual({
      account: "ana@example.com",
      email: "ana@example.com",
      name: "Ana",
      subject: "ana-0001",
    });
  });

  it("goes by any name the provider gives, on one line", async () => {
    provider.account = { name: "Ana\n\u202Edos  Santos\t", sub: "x" };
    await expect(come()).resolves.toStrictEqual({
      account: "Ana dos Santos",
      name: "Ana dos Santos",
      subject: "x",
    });
    provider.account = { sub: "x" };
    await expect(come()).resolves.toStrictEqual({ subject: "x" });
  });

  it("goes by an address only when the provider vouches for it", async () => {
    provider.account = {
      email: "ana@example.com",
      email_verified: false,
      name: "Outra Pessoa",
      preferred_username: "outra",
      sub: "x",
    };
    await expect(come()).resolves.toStrictEqual({
      account: "outra",
      name: "Outra Pessoa",
      subject: "x",
    });
    provider.account = {
      email: "ana@example.com",
      email_verified: false,
      sub: "x",
    };
    await expect(come()).resolves.toStrictEqual({ subject: "x" });
  });

  it.each([
    ["Ana@Example.COM", true, "ana@example.com"],
    ["ana@example.com", "true", undefined],
    ["ana@example.com", 1, undefined],
    ["ana@example.com", undefined, undefined],
    ["ana@example.com\n", true, "ana@example.com"],
    ["ana@example.com, bia@example.com", true, undefined],
    ["ana", true, undefined],
    [["ana@example.com"], true, undefined],
  ])(
    "has the address %j, said to be checked with %j, as %j",
    async (...row) => {
      const [email, verified, read] = row;
      provider.lies = {
        claims: (claims) => ({ ...claims, email, email_verified: verified }),
      };
      const came = await come();
      expect(came.email).toBe(read);
    }
  );

  it("is told with the secret in the form, or with none", async () => {
    provider.lies = {
      document: {
        token_endpoint_auth_methods_supported: ["client_secret_post"],
      },
    };
    await expect(come()).resolves.toMatchObject({ subject: "ana-0001" });
    provider.clientSecret = undefined;
    provider.lies = {};
    providers = open();
    await expect(come()).resolves.toMatchObject({ subject: "ana-0001" });
  });

  it("is asked with proofs of its own each time, kept from the address", async () => {
    const one = await providers.pageFor(client(), REDIRECT);
    const two = await providers.pageFor(client(), REDIRECT);
    const said = [one, two].flatMap(({ departure }) => [
      departure.nonce,
      departure.state,
      departure.verifier,
    ]);
    expect(new Set(said).size).toBe(6);
    expect(one.url).not.toContain(one.departure.verifier);
  });

  it("is known by a key the provider changed", async () => {
    await come();
    await provider.rotate();
    await expect(come()).resolves.toMatchObject({ subject: "ana-0001" });
  });
});

type Claims = (c: JWTPayload) => JWTPayload;

const without =
  (name: string): Claims =>
  (c) =>
    Object.fromEntries(Object.entries(c).filter(([key]) => key !== name));

const seconds = (): number => Math.floor(now / 1000);

describe("what the provider says is turned down", () => {
  it.each<[string, Claims]>([
    ["for another server", (c) => ({ ...c, aud: "another-app" })],
    [
      "for two, without saying which",
      (c) => ({ ...c, aud: [c.aud, "another-app"].flat().map(String) }),
    ],
    ["given to another server", (c) => ({ ...c, azp: "another-app" })],
    ["from another one", (c) => ({ ...c, iss: "https://evil.example" })],
    ["for another visit", (c) => ({ ...c, nonce: "another" })],
    ["for no visit", without("nonce")],
    ["over", (c) => ({ ...c, exp: seconds() - 61 })],
    ["without an end", without("exp")],
    ["of nobody", without("sub")],
    ["of an empty name", (c) => ({ ...c, sub: "" })],
    ["of too long a name", (c) => ({ ...c, sub: "s".repeat(256) })],
  ])("when it is %s", async (_what, claims) => {
    provider.lies = { claims };
    await expect(come()).rejects.toMatchObject({ problem: "untrusted" });
  });

  it("but not when it is for this server among others", async () => {
    provider.lies = {
      claims: (c) => ({
        ...c,
        aud: [provider.clientId, "another-app"],
        azp: provider.clientId,
      }),
    };
    await expect(come()).resolves.toMatchObject({ subject: "ana-0001" });
  });

  it.each<[string, (claims: JWTPayload) => Promise<string> | string]>([
    ["nobody signed it", (claims) => new UnsecuredJWT(claims).encode()],
    [
      "a shared secret did",
      async (claims) =>
        await new SignJWT(claims)
          .setProtectedHeader({ alg: "HS256" })
          .sign(new TextEncoder().encode("a fake secret long enough to sign")),
    ],
    [
      "someone else's key did",
      async (claims) =>
        await new SignJWT(claims)
          .setProtectedHeader({ alg: "RS256" })
          .sign(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey),
    ],
    ["it is something else", () => "not a token"],
  ])("when %s", async (_what, made) => {
    const asked = await providers.pageFor(client(), REDIRECT);
    const token = await made({
      aud: provider.clientId,
      exp: seconds() + 300,
      iat: seconds(),
      iss: provider.issuer,
      nonce: asked.departure.nonce,
      sub: "ana-0001",
    });
    provider.lies = { token: () => token };
    const back = await FakeOidc.visit(asked.url);
    await expect(
      providers.whoCame(client(), {
        code: back.searchParams.get("code"),
        departure: asked.departure,
        issuer: null,
        redirectUri: REDIRECT,
      })
    ).rejects.toMatchObject({ problem: "untrusted" });
  });
});

describe("a way back that isn't this one's", () => {
  it("is refused: another visit's proof, no code, a code used before", async () => {
    const other = { departure: { verifier: "x".repeat(43) } };
    await expect(come(other)).rejects.toMatchObject({ problem: "refused" });
    await expect(come({ code: null })).rejects.toMatchObject({
      problem: "refused",
    });
    await expect(come({ code: "c".repeat(5000) })).rejects.toMatchObject({
      problem: "refused",
    });
    const asked = await providers.pageFor(client(), REDIRECT);
    const back = await FakeOidc.visit(asked.url);
    const again = async () =>
      await providers.whoCame(client(), {
        code: back.searchParams.get("code"),
        departure: asked.departure,
        issuer: null,
        redirectUri: REDIRECT,
      });
    await again();
    await expect(again()).rejects.toMatchObject({ problem: "refused" });
  });

  it("is refused when it names another provider, or none when it must", async () => {
    const evil = { issuer: "https://evil.example" };
    await expect(come(evil)).rejects.toMatchObject({ problem: "stranger" });
    await expect(come({ issuer: provider.issuer })).resolves.toMatchObject({
      subject: "ana-0001",
    });
    provider.lies = {
      document: { authorization_response_iss_parameter_supported: true },
    };
    providers = open();
    await expect(come()).rejects.toMatchObject({ problem: "stranger" });
  });

  it("says when the provider doesn't take this server's id or secret", async () => {
    const old = { client: { clientSecret: "an old one" } };
    await expect(come(old)).rejects.toMatchObject({ problem: "client" });
  });
});

describe("the provider's own document", () => {
  it.each<[string, Record<string, unknown>]>([
    ["stranger", { issuer: "https://evil.example" }],
    ["protocol", { issuer: 7 }],
    ["protocol", { token_endpoint: undefined }],
    ["protocol", { jwks_uri: "http://id.example.com/keys" }],
    ["protocol", { authorization_endpoint: "data:text/html,hello" }],
    ["protocol", { id_token_signing_alg_values_supported: ["HS256", "none"] }],
  ])("is a %s saying %o", async (problem, document) => {
    provider.lies = { document };
    await expect(providers.ask(provider.issuer)).rejects.toMatchObject({
      problem,
    });
  });

  it("isn't compared when its name is too long to be one", async () => {
    const issuer = `${provider.issuer}${"/".repeat(600)}`;
    provider.lies = { document: { issuer } };
    await expect(providers.ask(provider.issuer)).rejects.toMatchObject({
      problem: "stranger",
    });
  });

  it("keeps the ending slash some providers sign with", async () => {
    provider.lies = {
      claims: (c) => ({ ...c, iss: `${provider.issuer}/` }),
      document: { issuer: `${provider.issuer}/` },
    };
    const { issuer } = await providers.ask(provider.issuer);
    expect(issuer).toBe(`${provider.issuer}/`);
    await expect(come({ client: { issuer } })).resolves.toMatchObject({
      subject: "ana-0001",
    });
  });

  it("is asked for once in a while, and again after a failure", async () => {
    const reads = () =>
      provider.asked.filter((a) => a.includes("well-known")).length;
    await Promise.all([come(), come()]);
    await come();
    expect(reads()).toBe(1);
    now += LATER;
    await providers.pageFor(client(), REDIRECT);
    expect(reads()).toBe(2);
    now += LATER;
    provider.lies = {
      instead: (_path, res) => {
        res.writeHead(503).end();
        return true;
      },
    };
    const down = providers.pageFor(client(), REDIRECT);
    await expect(down).rejects.toMatchObject({ problem: "unreachable" });
    provider.lies = {};
    await providers.pageFor(client(), REDIRECT);
    expect(reads()).toBe(4);
  });

  it("is refused when it starts calling itself something else", async () => {
    await come();
    now += LATER;
    provider.lies = { document: { issuer: `${provider.issuer}/` } };
    await expect(come()).rejects.toMatchObject({ problem: "stranger" });
  });
});

describe("a provider that can't be reached", () => {
  it("isn't looked for inside the network unless the operator lets it", async () => {
    const outside = open({ internal: [] });
    await expect(outside.ask(provider.issuer)).rejects.toMatchObject({
      problem: "insecure",
    });
    const secure = provider.issuer.replace("http:", "https:");
    await expect(outside.ask(secure)).rejects.toMatchObject({
      problem: "inside",
    });
    expect(provider.asked).toStrictEqual([]);
  });

  it.each<[string, string, (res: ServerResponse) => unknown]>([
    ["timeout", "never answers", () => "nothing"],
    [
      "too-large",
      "never stops",
      (res) => res.writeHead(200).end("x".repeat(200_000)),
    ],
    [
      "protocol",
      "shows a page",
      (res) => res.writeHead(200).end("<html>hello</html>"),
    ],
    [
      "protocol",
      "sends it elsewhere",
      (res) => res.writeHead(302, { location: "http://127.0.0.1:1/" }).end(),
    ],
    ["unreachable", "hangs up", (res) => res.destroy()],
  ])("is a %s when it %s", async (problem, _what, answer) => {
    provider.lies = {
      instead: (_path, res) => {
        answer(res);
        return true;
      },
    };
    const quick = open({ timeoutMs: problem === "timeout" ? 150 : 5000 });
    await expect(quick.ask(provider.issuer)).rejects.toMatchObject({ problem });
  });
});
