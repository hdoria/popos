// Signing in to a connector as MCP's authorization says (docs/adr/0011): find
// who signs people in for it, register there (or use the company's own app),
// send the person to its page with PKCE and a one-use state, and trade what
// comes back for tokens. The protocol's own steps are the MCP SDK's, over the
// guarded fetch; what to ask for and what to accept is decided here.
import { randomBytes } from "node:crypto";

import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import {
  checkResourceAllowed,
  resourceUrlFromServerUrl,
} from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

import { RemoteError, remoteProblem } from "./problem";
import type { RemoteProblem } from "./problem";
import type { RemoteFetch } from "./reach";
import { withRemote } from "./session";

export interface OwnApp {
  clientId: string;
  clientSecret?: string;
}

// Where the sign-in's tokens come from, with what asking for them takes.
export interface TokenSource {
  // The parts of the server's metadata a renewal needs.
  authority: AuthorizationServerMetadata;
  client: OAuthClientInformationMixed;
  resource?: string;
}
export interface Tokens {
  access: string;
  refresh?: string;
  // Unset: the service did not say.
  expiresAt?: number;
}
export interface Grant extends TokenSource {
  tokens: Tokens;
}

// A sign-in a person was sent to finish on the service's page.
export interface PendingSignIn extends TokenSource {
  redirectUrl: string;
  state: string;
  verifier: string;
  // Whether what comes back must say who signed the person in (RFC 9207).
  saysIssuer: boolean;
}

export interface SignInRequest {
  url: string;
  redirectUrl: string;
  app?: OwnApp;
  // What to ask for, when the catalog knows.
  scope?: string;
  // Parameters a provider's page takes beyond the standard ones.
  extra?: Record<string, string>;
  // Refuses the address the code is traded and the sign-in renewed at. Asked
  // before this server registers there: a refusal leaves no app behind.
  mayTrade?: (url: string) => Promise<void>;
}

export interface OAuthOptions {
  fetch: RemoteFetch;
  name: string;
  signal: AbortSignal;
  // Origins the operator allows without https (reach.ts).
  internal?: readonly string[];
  now?: () => number;
}

type ServerInfo = Awaited<ReturnType<typeof discoverOAuthServerInfo>>;

const TOKEN_MAX = 16_000;
// What a sign-in keeps besides its tokens, in all: the seal has a limit.
const KEPT_MAX = 32_000;
// A token this close to its end is renewed first.
const RENEW_BEFORE_MS = 60_000;

const bytes = (text: string): number => Buffer.byteLength(text);

const bounded =
  (o: OAuthOptions): RemoteFetch =>
  async (url, init) =>
    await o.fetch(url, { ...init, signal: o.signal });

// Words for a failure that passes, the standard's and the services' own.
const PASSING = new Set([
  "fatal_error",
  "internal_error",
  "rate_limit_exceeded",
  "rate_limited",
  "ratelimited",
  "server_error",
  "service_unavailable",
  "slow_down",
  "temporarily_unavailable",
  "too_many_requests",
]);

// The error a token endpoint names, when it names one and gives no token.
function refusalIn(text: string): string | undefined {
  let said: unknown;
  try {
    said = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (
    typeof said !== "object" ||
    said === null ||
    "access_token" in said ||
    !("error" in said) ||
    typeof said.error !== "string" ||
    said.error === ""
  ) {
    return undefined;
  }
  return said.error;
}

// A sign-in is over only when the service says so in words of its own, which
// some do with a 200. A page from a proxy, or no words at all, may pass.
const refusedProblem = (
  status: number,
  code: string | undefined
): RemoteProblem =>
  status === 429 || status >= 500 || code === undefined || PASSING.has(code)
    ? "unreachable"
    : "unauthorized";

// Asks the token endpoint. The SDK gives one name to every error it does not
// know, so what was refused is read here.
async function askTokens(
  o: OAuthOptions,
  ask: (fetchFn: RemoteFetch) => Promise<OAuthTokens>
): Promise<OAuthTokens> {
  try {
    return await ask(async (url, init) => {
      const answer = await bounded(o)(url, init);
      const text = await answer.text();
      const code = refusalIn(text);
      if (!answer.ok || code !== undefined) {
        throw new RemoteError(refusedProblem(answer.status, code));
      }
      return new Response(text, {
        headers: answer.headers,
        status: answer.status,
      });
    });
  } catch (error) {
    throw new RemoteError(remoteProblem(error));
  }
}

function tokensOf(said: OAuthTokens, now: number, before?: Tokens): Tokens {
  const refresh = said.refresh_token ?? before?.refresh;
  if (
    said.access_token === "" ||
    bytes(said.access_token) > TOKEN_MAX ||
    bytes(refresh ?? "") > TOKEN_MAX
  ) {
    throw new RemoteError("protocol");
  }
  return {
    access: said.access_token,
    ...(refresh === undefined ? {} : { refresh }),
    ...(said.expires_in === undefined
      ? {}
      : { expiresAt: now + said.expires_in * 1000 }),
  };
}

// What the service answers whoever comes without a sign-in: which scope it
// wants and where it says who signs people in.
async function challenge(
  url: string,
  o: OAuthOptions
): Promise<ReturnType<typeof extractWWWAuthenticateParams>> {
  let asked: ReturnType<typeof extractWWWAuthenticateParams> = {};
  const fetch: RemoteFetch = async (at, init) => {
    const answer = await o.fetch(at, init);
    if (answer.status === 401) {
      asked = extractWWWAuthenticateParams(answer);
    }
    return answer;
  };
  try {
    await withRemote({ url }, { ...o, fetch }, async () => {
      // Opening it is the question.
    });
  } catch (error) {
    const problem = remoteProblem(error);
    if (!["forbidden", "rejected", "unauthorized"].includes(problem)) {
      throw error;
    }
  }
  return asked;
}

const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];

// Only what is used later is kept: a server's whole metadata can be large.
const partsOf = (
  m: AuthorizationServerMetadata
): AuthorizationServerMetadata => ({
  authorization_endpoint: m.authorization_endpoint,
  issuer: m.issuer,
  response_types_supported: ["code"],
  token_endpoint: m.token_endpoint,
  ...(m.token_endpoint_auth_methods_supported === undefined
    ? {}
    : {
        token_endpoint_auth_methods_supported: AUTH_METHODS.filter(
          (method) =>
            m.token_endpoint_auth_methods_supported?.includes(method) === true
        ),
      }),
});

const bare = (url: string): string => url.replace(/\/$/u, "");

// Who signs people in, only when it answers for the address it was found at
// (RFC 8414, 3.3): no service passes another's issuer for its own. It may still
// send the person to a page elsewhere, and then the issuer the page says on the
// way back (RFC 9207) is what tells, where that page says one.
function authorityOf(found: ServerInfo): AuthorizationServerMetadata {
  const { authorizationServerMetadata: metadata, authorizationServerUrl } =
    found;
  if (metadata === undefined) {
    throw new RemoteError("protocol");
  }
  if (bare(metadata.issuer) !== bare(authorizationServerUrl)) {
    throw new RemoteError("stranger");
  }
  return metadata;
}

// Whether two sign-ins are at the same place. The company's own app is for the
// one it was typed for.
export const sameAuthority = (a: TokenSource, b: TokenSource): boolean =>
  a.authority.issuer === b.authority.issuer &&
  a.authority.token_endpoint === b.authority.token_endpoint;

function resourceOf(
  url: string,
  resource: string | undefined
): string | undefined {
  if (
    resource !== undefined &&
    !checkResourceAllowed({
      configuredResource: resource,
      requestedResource: resourceUrlFromServerUrl(url),
    })
  ) {
    throw new RemoteError("protocol");
  }
  return resource;
}

const authMethod = (supported: string[] | undefined): string =>
  supported === undefined || supported.includes("none")
    ? "none"
    : (["client_secret_post", "client_secret_basic"].find((m) =>
        supported.includes(m)
      ) ?? "none");

// What to ask for: what the catalog knows, or else what the service says.
function scopeOf(
  wanted: string | undefined,
  { authorizationServerMetadata, resourceMetadata }: ServerInfo
): { scope?: string } {
  const named = wanted ?? resourceMetadata?.scopes_supported?.join(" ") ?? "";
  const scopes = new Set(named.split(" ").filter((s) => s !== ""));
  // Without it, some services end the sign-in with the first token.
  if (
    authorizationServerMetadata?.scopes_supported?.includes(
      "offline_access"
    ) === true
  ) {
    scopes.add("offline_access");
  }
  return scopes.size === 0 ? {} : { scope: [...scopes].join(" ") };
}

// The company's own app, or this server registered there on the spot.
async function clientOf(
  r: SignInRequest,
  found: ServerInfo,
  scope: { scope?: string },
  o: OAuthOptions
): Promise<OAuthClientInformationMixed | undefined> {
  const { app } = r;
  if (app !== undefined) {
    return {
      client_id: app.clientId,
      ...(app.clientSecret === undefined
        ? {}
        : { client_secret: app.clientSecret }),
    };
  }
  const metadata = found.authorizationServerMetadata;
  if (metadata?.registration_endpoint === undefined) {
    return undefined;
  }
  let status = 0;
  const fetchFn: RemoteFetch = async (url, init) => {
    const answer = await bounded(o)(url, init);
    ({ status } = answer);
    return answer;
  };
  try {
    const registered = await registerClient(found.authorizationServerUrl, {
      clientMetadata: {
        client_name: o.name,
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: [r.redirectUrl],
        response_types: ["code"],
        token_endpoint_auth_method: authMethod(
          metadata.token_endpoint_auth_methods_supported
        ),
        ...scope,
      },
      fetchFn,
      metadata,
    });
    return {
      client_id: registered.client_id,
      ...(registered.client_secret === undefined
        ? {}
        : { client_secret: registered.client_secret }),
    };
  } catch (error) {
    if (!(error instanceof OAuthError)) {
      throw error;
    }
    // Down for now, by its status or its own word: asking for an app of the
    // company's would send the person to make one for nothing.
    const passing =
      status === 429 ||
      status >= 500 ||
      ["temporarily_unavailable", "too_many_requests"].includes(
        error.errorCode
      );
    if (passing) {
      throw new RemoteError("unreachable");
    }
    // Some offer registration and turn away whoever they do not know.
    return undefined;
  }
}

// Where to send the person, and what finishing takes. "no-registration": the
// service only signs in apps registered with it ahead of time.
export async function beginSignIn(
  r: SignInRequest,
  o: OAuthOptions
): Promise<{ page: string; pending: PendingSignIn } | "no-registration"> {
  const asked = await challenge(r.url, o);
  const found = await discoverOAuthServerInfo(r.url, {
    fetchFn: bounded(o),
    ...(asked.resourceMetadataUrl === undefined
      ? {}
      : { resourceMetadataUrl: asked.resourceMetadataUrl }),
  });
  const metadata = authorityOf(found);
  const resource = resourceOf(r.url, found.resourceMetadata?.resource);
  const scope = scopeOf(r.scope ?? asked.scope, found);
  await r.mayTrade?.(metadata.token_endpoint);
  const client = await clientOf(r, found, scope, o);
  if (client === undefined) {
    return "no-registration";
  }
  const source: TokenSource = {
    authority: partsOf(metadata),
    client,
    ...(resource === undefined ? {} : { resource }),
  };
  if (bytes(JSON.stringify(source)) > KEPT_MAX) {
    throw new RemoteError("too-large");
  }
  const state = randomBytes(32).toString("base64url");
  const { authorizationUrl: page, codeVerifier } = await startAuthorization(
    found.authorizationServerUrl,
    {
      clientInformation: client,
      metadata,
      redirectUrl: r.redirectUrl,
      state,
      ...scope,
      ...(resource === undefined ? {} : { resource }),
    }
  );
  // The person's browser opens it.
  if (
    page.protocol !== "https:" &&
    o.internal?.includes(page.origin) !== true
  ) {
    throw new RemoteError("insecure");
  }
  for (const [name, value] of Object.entries(r.extra ?? {})) {
    page.searchParams.set(name, value);
  }
  return {
    page: page.href,
    pending: {
      ...source,
      redirectUrl: r.redirectUrl,
      saysIssuer:
        "authorization_response_iss_parameter_supported" in metadata &&
        metadata.authorization_response_iss_parameter_supported === true,
      state,
      verifier: codeVerifier,
    },
  };
}

export async function finishSignIn(
  pending: PendingSignIn,
  back: { code: string; iss?: string },
  o: OAuthOptions
): Promise<Grant> {
  const { authority, client, resource } = pending;
  // Another server's answer brought to this sign-in (RFC 9207).
  const wrongIssuer =
    back.iss === undefined ? pending.saysIssuer : back.iss !== authority.issuer;
  if (wrongIssuer) {
    throw new RemoteError("unauthorized");
  }
  const said = await askTokens(
    o,
    async (fetchFn) =>
      await exchangeAuthorization(authority.issuer, {
        authorizationCode: back.code,
        clientInformation: client,
        codeVerifier: pending.verifier,
        fetchFn,
        metadata: authority,
        redirectUri: pending.redirectUrl,
        ...(resource === undefined ? {} : { resource }),
      })
  );
  return {
    authority,
    client,
    tokens: tokensOf(said, (o.now ?? Date.now)()),
    ...(resource === undefined ? {} : { resource }),
  };
}

export const due = ({ tokens }: Grant, now: number): boolean =>
  tokens.expiresAt !== undefined && tokens.expiresAt - now < RENEW_BEFORE_MS;

// The same sign-in with new tokens. "unauthorized": it is over, and only a
// person can start another.
export async function renewGrant(
  grant: Grant,
  o: OAuthOptions
): Promise<Grant> {
  const { authority, client, resource, tokens } = grant;
  if (tokens.refresh === undefined) {
    throw new RemoteError("unauthorized");
  }
  const { refresh } = tokens;
  const said = await askTokens(
    o,
    async (fetchFn) =>
      await refreshAuthorization(authority.issuer, {
        clientInformation: client,
        fetchFn,
        metadata: authority,
        refreshToken: refresh,
        ...(resource === undefined ? {} : { resource }),
      })
  );
  return { ...grant, tokens: tokensOf(said, (o.now ?? Date.now)(), tokens) };
}
