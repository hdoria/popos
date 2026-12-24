// Signing in with the company's account (docs/adr/0014): the steps of OpenID
// Connect's authorization code flow, over the guarded fetch connectors use
// (../remote-mcp/reach.ts). Nothing here knows who the people are, keeps
// anything in the database or answers a browser.
//
// The provider is told apart by its issuer, and the person by its `sub`: the
// email or name it also says finds no one, and is for showing and for picking an
// invite (../postgres/company-invites.ts).
import { createHash, randomBytes } from "node:crypto";

import { createLocalJWKSet, jwtVerify } from "jose";
import type { JSONWebKeySet, JWTPayload } from "jose";

import { signInEmail } from "../../shared/sign-in-email";
import { MAX_NAME } from "../people-rules";
import { reachFrom } from "../remote-mcp/reach";
import type { RemoteFetch } from "../remote-mcp/reach";
import { OidcError, oidcError } from "./problem";

export interface CompanyClient {
  clientId: string;
  // Unset: the provider knows this server as a public client.
  clientSecret?: string;
  issuer: string;
}

// What the browser that left for the provider's page must bring back.
export interface Departure {
  nonce: string;
  state: string;
  verifier: string;
}

export interface CompanyIdentity {
  // The email or name the provider shows it by, when it says one.
  account?: string;
  // Only an address the provider says it checked, written as people sign in
  // with it here: whom an invite is for is told by it (../postgres/company-invites.ts).
  email?: string;
  // What the person is called there: a first guess, for them to change.
  name?: string;
  subject: string;
}

export interface Provider {
  algorithms: string[];
  authorization: string;
  issuer: string;
  jwks: string;
  saysIssuer: boolean;
  secretInBody: boolean;
  token: string;
}

export interface OidcOptions {
  fetch: RemoteFetch;
  // Origins the operator allows inside the server's network (reach.ts).
  internal: readonly string[];
  now?: () => number;
  timeoutMs?: number;
}

interface Known {
  at: number;
  found: Promise<Provider>;
  issuer: string;
}

interface Call {
  body?: string;
  headers?: Record<string, string>;
  method?: string;
  signal: AbortSignal;
}

// The largest answer read from a provider: its document and keys take a few
// kilobytes.
export const PROVIDER_MAX_BYTES = 512 * 1024;

const WELL_KNOWN = "/.well-known/openid-configuration";
const SCOPE = "openid email profile";
// Only signatures checked with a public key: one made with the client's own
// secret (HS256) could be made by whoever holds that secret.
const ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "Ed25519",
];
const TIMEOUT_MS = 10_000;
const KNOWN_MS = 10 * 60_000;
const CLOCK_SECONDS = 60;
const LONGEST_SUBJECT = 255;
const LONGEST_ACCOUNT = 254;
const LONGEST_CODE = 4096;
const LONGEST_ISSUER = 500;

const random = (): string => randomBytes(32).toString("base64url");

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? { ...value }
    : undefined;

const texts = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];

const withoutSlash = (text: string): string => text.replace(/\/+$/u, "");

// An issuer as someone pastes it: its own address, or that of its document.
export function typedIssuer(value: unknown): string | undefined {
  const typed = typeof value === "string" ? value.trim() : "";
  if (typed === "" || typed.length > LONGEST_ISSUER || !URL.canParse(typed)) {
    return undefined;
  }
  const url = new URL(typed);
  const plain =
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "";
  if (!plain) {
    return undefined;
  }
  const bare = withoutSlash(url.href);
  return bare.endsWith(WELL_KNOWN) ? bare.slice(0, -WELL_KNOWN.length) : bare;
}

// Where a document names an address: one this server may call, and a browser
// may be sent to.
function endpoint(value: unknown, internal: readonly string[]): string {
  if (typeof value === "string" && URL.canParse(value)) {
    const url = new URL(value);
    if (url.protocol === "https:" || internal.includes(url.origin)) {
      return url.href;
    }
  }
  throw new OidcError("protocol");
}

function providerIn(
  said: unknown,
  issuer: string,
  internal: readonly string[]
): Provider {
  const doc = record(said);
  if (!doc || typeof doc.issuer !== "string") {
    throw new OidcError("protocol");
  }
  // Before its slashes are looked at: the time that takes grows with its length.
  if (doc.issuer.length > LONGEST_ISSUER) {
    throw new OidcError("stranger");
  }
  if (withoutSlash(doc.issuer) !== withoutSlash(issuer)) {
    throw new OidcError("stranger");
  }
  const signs = texts(doc.id_token_signing_alg_values_supported);
  const algorithms = ALGORITHMS.filter((a) => signs.includes(a));
  if (algorithms.length === 0) {
    throw new OidcError("protocol");
  }
  const ways = texts(doc.token_endpoint_auth_methods_supported);
  return {
    algorithms,
    authorization: endpoint(doc.authorization_endpoint, internal),
    issuer: doc.issuer,
    jwks: endpoint(doc.jwks_uri, internal),
    saysIssuer: doc.authorization_response_iss_parameter_supported === true,
    // Not saying means the header, as the standard has it.
    secretInBody:
      ways.includes("client_secret_post") &&
      !ways.includes("client_secret_basic"),
    token: endpoint(doc.token_endpoint, internal),
  };
}

// A form's way of writing a value, which the header's id and secret take too
// (RFC 6749, 2.3.1).
const formWritten = (text: string): string =>
  new URLSearchParams({ v: text }).toString().slice("v=".length);

// Words of a token endpoint that mean this server's own id or secret.
const ABOUT_US = new Set(["invalid_client", "unauthorized_client"]);

function refusedKind(status: number, said: unknown): OidcError {
  const code = record(said)?.error;
  if (typeof code === "string" && ABOUT_US.has(code)) {
    return new OidcError("client");
  }
  if (status === 429 || status >= 500) {
    return new OidcError("unreachable");
  }
  if (code === "invalid_grant") {
    return new OidcError("refused");
  }
  return new OidcError(status === 401 ? "client" : "protocol");
}

// On one line, and of a length to show.
const shown = (value: unknown, longest: number): string =>
  typeof value === "string"
    ? value
        .replaceAll(/[\p{C}\s]+/gu, " ")
        .trim()
        .slice(0, longest)
    : "";

// An address the provider doesn't vouch for may be anyone's, typed by whoever
// has the account there. Only its own `true` counts: some send the word, or
// nothing at all.
const vouched = (claims: JWTPayload): unknown =>
  claims.email_verified === true ? claims.email : undefined;

// What the provider calls the account, for people to read.
const accountIn = (claims: JWTPayload): string | undefined =>
  [vouched(claims), claims.preferred_username, claims.name]
    .map((v) => shown(v, LONGEST_ACCOUNT))
    .find((v) => v !== "");

const isKeySet = (value: unknown): value is JSONWebKeySet =>
  Array.isArray(record(value)?.keys);

async function claimsOf(
  token: string,
  keys: JSONWebKeySet,
  o: { clientId: string; nonce: string; now: number; provider: Provider }
): Promise<JWTPayload> {
  try {
    const { payload } = await jwtVerify(token, createLocalJWKSet(keys), {
      algorithms: o.provider.algorithms,
      audience: o.clientId,
      clockTolerance: CLOCK_SECONDS,
      currentDate: new Date(o.now),
      issuer: o.provider.issuer,
      requiredClaims: ["exp", "iat", "sub"],
    });
    const party = payload.azp;
    const ours =
      payload.nonce === o.nonce &&
      (party === undefined
        ? !Array.isArray(payload.aud) || payload.aud.length === 1
        : party === o.clientId);
    if (ours) {
      return payload;
    }
  } catch {
    // Its words may carry the token.
  }
  throw new OidcError("untrusted");
}

export class OidcProviders {
  // There is one provider at a time, and what it last said of itself.
  private last: Known | undefined;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly way: Pick<OidcOptions, "fetch" | "internal">;

  constructor(o: OidcOptions) {
    this.way = { fetch: o.fetch, internal: o.internal };
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? TIMEOUT_MS;
  }

  // Asks the provider who it is, whatever this server knew of it before.
  async ask(issuer: string): Promise<Provider> {
    const asked = { at: this.now(), found: this.discover(issuer), issuer };
    this.last = asked;
    try {
      const provider = await asked.found;
      asked.issuer = provider.issuer;
      return provider;
    } catch (error) {
      if (this.last === asked) {
        this.last = undefined;
      }
      throw error;
    }
  }

  // The address of the provider's page for this departure.
  async pageFor(
    client: CompanyClient,
    redirectUri: string
  ): Promise<{ departure: Departure; url: string }> {
    const provider = await this.providerOf(client);
    const departure = { nonce: random(), state: random(), verifier: random() };
    const url = new URL(provider.authorization);
    const says = {
      client_id: client.clientId,
      code_challenge: createHash("sha256")
        .update(departure.verifier)
        .digest("base64url"),
      code_challenge_method: "S256",
      nonce: departure.nonce,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: SCOPE,
      state: departure.state,
    };
    for (const [name, value] of Object.entries(says)) {
      url.searchParams.set(name, value);
    }
    return { departure, url: url.href };
  }

  // Who came back, once the provider vouches for the code they brought.
  async whoCame(
    client: CompanyClient,
    o: {
      code: string | null;
      departure: Departure;
      issuer: string | null;
      redirectUri: string;
    }
  ): Promise<CompanyIdentity> {
    const provider = await this.providerOf(client);
    if (o.issuer === null ? provider.saysIssuer : o.issuer !== client.issuer) {
      throw new OidcError("stranger");
    }
    if (o.code === null || o.code === "" || o.code.length > LONGEST_CODE) {
      throw new OidcError("refused");
    }
    const signal = AbortSignal.timeout(this.timeoutMs);
    const token = await this.trade(
      client,
      provider,
      { ...o, code: o.code },
      signal
    );
    // Asked for on every sign-in, so a key the provider changed is known.
    const keys = await this.read(client.issuer, provider.jwks, { signal });
    if (!isKeySet(keys.said) || !keys.ok) {
      throw new OidcError("protocol");
    }
    const claims = await claimsOf(token, keys.said, {
      clientId: client.clientId,
      nonce: o.departure.nonce,
      now: this.now(),
      provider,
    });
    const { sub } = claims;
    if (typeof sub !== "string" || sub === "" || sub.length > LONGEST_SUBJECT) {
      throw new OidcError("untrusted");
    }
    const account = accountIn(claims);
    const email = signInEmail(vouched(claims));
    const name = shown(claims.name, MAX_NAME);
    return {
      subject: sub,
      ...(account === undefined ? {} : { account }),
      ...(email === undefined ? {} : { email }),
      ...(name === "" ? {} : { name }),
    };
  }

  private async trade(
    client: CompanyClient,
    provider: Provider,
    o: { code: string; departure: Departure; redirectUri: string },
    signal: AbortSignal
  ): Promise<string> {
    const { clientId, clientSecret } = client;
    const inHeader = clientSecret !== undefined && !provider.secretInBody;
    const body = new URLSearchParams({
      code: o.code,
      code_verifier: o.departure.verifier,
      grant_type: "authorization_code",
      redirect_uri: o.redirectUri,
      ...(inHeader ? {} : { client_id: clientId }),
      ...(clientSecret === undefined || inHeader
        ? {}
        : { client_secret: clientSecret }),
    });
    const both = `${formWritten(clientId)}:${formWritten(clientSecret ?? "")}`;
    const answer = await this.read(client.issuer, provider.token, {
      body: body.toString(),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(inHeader
          ? { authorization: `Basic ${Buffer.from(both).toString("base64")}` }
          : {}),
      },
      method: "POST",
      signal,
    });
    const token = record(answer.said)?.id_token;
    if (answer.ok && typeof token === "string") {
      return token;
    }
    throw refusedKind(answer.status, answer.said);
  }

  // A provider that starts calling itself something else is not the one the
  // people here linked their accounts at.
  private async providerOf(client: CompanyClient): Promise<Provider> {
    const { last } = this;
    const known =
      last?.issuer === client.issuer && this.now() - last.at < KNOWN_MS;
    const provider = known ? await last.found : await this.ask(client.issuer);
    if (provider.issuer !== client.issuer) {
      throw new OidcError("stranger");
    }
    return provider;
  }

  private async discover(issuer: string): Promise<Provider> {
    const { internal } = reachFrom(issuer, this.way);
    const answer = await this.read(
      issuer,
      `${withoutSlash(issuer)}${WELL_KNOWN}`,
      { signal: AbortSignal.timeout(this.timeoutMs) }
    );
    if (answer.status === 429 || answer.status >= 500) {
      throw new OidcError("unreachable");
    }
    if (!answer.ok) {
      throw new OidcError("protocol");
    }
    return providerIn(answer.said, issuer, internal);
  }

  // One call, and what it answered when that was JSON.
  private async read(
    issuer: string,
    url: string,
    init: Call
  ): Promise<{ ok: boolean; said: unknown; status: number }> {
    try {
      const { fetch } = reachFrom(issuer, this.way);
      const answer = await fetch(url, {
        ...init,
        headers: { accept: "application/json", ...init.headers },
      });
      const text = await answer.text();
      let said: unknown;
      try {
        said = JSON.parse(text);
      } catch {
        said = undefined;
      }
      return { ok: answer.ok, said, status: answer.status };
    } catch (error) {
      throw oidcError(error);
    }
  }
}
