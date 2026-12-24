// A company's identity provider for tests: OpenID Connect's authorization code
// flow as the real ones answer it, on this machine, with accounts it makes up.
// Each test may make it lie in one way (`lies`) and see what the server does.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWK, JWTPayload } from "jose";

export interface FakeAccount {
  email?: string;
  email_verified?: boolean;
  name?: string;
  preferred_username?: string;
  sub: string;
}

export interface Lies {
  claims?: (claims: JWTPayload) => JWTPayload;
  // Over what its document says.
  document?: Record<string, unknown>;
  // Answers a path itself, before the rest.
  instead?: (path: string, res: ServerResponse) => boolean;
  // The whole ID token.
  token?: () => string;
}

interface Granted {
  account: FakeAccount;
  challenge: string;
  nonce: string;
  redirectUri: string;
}

export class FakeOidc {
  // Who is signed in at the provider, in whichever browser comes.
  account: FakeAccount = {
    email: "ana@example.com",
    name: "Ana",
    sub: "ana-0001",
  };
  readonly asked: string[] = [];
  readonly clientId = "popos-app";
  clientSecret: string | undefined = "fake provider secret: ~+/%";
  issuer = "";
  lies: Lies = {};
  private readonly codes = new Map<string, Granted>();
  private key: { jwk: JWK; kid: string; private: CryptoKey } | undefined;
  private readonly server = createServer((req, res) => {
    this.answer(req, res).catch(() => {
      res.writeHead(500).end();
    });
  });

  static async start(): Promise<FakeOidc> {
    const it = new FakeOidc();
    await it.rotate();
    it.server.listen(0, "127.0.0.1");
    await once(it.server, "listening");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- it listens on a port
    const { port } = it.server.address() as AddressInfo;
    it.issuer = `http://127.0.0.1:${port}`;
    return it;
  }

  async stop(): Promise<void> {
    const closed = once(this.server, "close");
    this.server.close();
    this.server.closeAllConnections();
    await closed;
  }

  // A new key signs from now on, and the old one is no longer published.
  async rotate(): Promise<void> {
    const pair = await generateKeyPair("RS256", { extractable: true });
    const kid = randomUUID();
    const jwk = { ...(await exportJWK(pair.publicKey)), alg: "RS256", kid };
    this.key = { jwk, kid, private: pair.privateKey };
  }

  // What a browser does on the provider's page: it goes there and is sent back.
  static async visit(url: string): Promise<URL> {
    const res = await fetch(url, { redirect: "manual" });
    const to = res.headers.get("location");
    if (to === null) {
      throw new Error(`the provider answered ${res.status}`);
    }
    return new URL(to);
  }

  private async sign(claims: JWTPayload): Promise<string> {
    if (!this.key) {
      throw new Error("no key");
    }
    return await new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: this.key.kid })
      .sign(this.key.private);
  }

  private async answer(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const url = new URL(req.url ?? "/", this.issuer);
    this.asked.push(`${req.method} ${url.pathname}`);
    if (this.lies.instead?.(url.pathname, res) === true) {
      return;
    }
    const json = (status: number, value: unknown): void => {
      res
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(value));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      json(200, {
        authorization_endpoint: `${this.issuer}/authorize`,
        id_token_signing_alg_values_supported: ["RS256"],
        issuer: this.issuer,
        jwks_uri: `${this.issuer}/keys`,
        token_endpoint: `${this.issuer}/token`,
        ...this.lies.document,
      });
    } else if (url.pathname === "/keys") {
      json(200, { keys: [this.key?.jwk] });
    } else if (url.pathname === "/authorize") {
      this.authorize(url.searchParams, res);
    } else if (url.pathname === "/token" && req.method === "POST") {
      await this.trade(req, json);
    } else {
      json(404, {});
    }
  }

  private authorize(asked: URLSearchParams, res: ServerResponse): void {
    const say = (name: string): string => asked.get(name) ?? "";
    const right =
      say("client_id") === this.clientId &&
      say("response_type") === "code" &&
      say("code_challenge_method") === "S256" &&
      say("scope").split(" ").includes("openid");
    if (!right) {
      res.writeHead(400).end();
      return;
    }
    const code = randomUUID();
    this.codes.set(code, {
      account: this.account,
      challenge: say("code_challenge"),
      nonce: say("nonce"),
      redirectUri: say("redirect_uri"),
    });
    const back = new URL(say("redirect_uri"));
    back.searchParams.set("code", code);
    back.searchParams.set("state", say("state"));
    res.writeHead(302, { location: back.href }).end();
  }

  // The id and secret, from the header or from the form.
  private known(req: IncomingMessage, form: URLSearchParams): boolean {
    const header = req.headers.authorization ?? "";
    const [id, secret] = header.startsWith("Basic ")
      ? Buffer.from(header.slice("Basic ".length), "base64")
          .toString("utf-8")
          .split(":")
          .map((v) => decodeURIComponent(v.replaceAll("+", " ")))
      : [form.get("client_id"), form.get("client_secret") ?? undefined];
    return id === this.clientId && secret === this.clientSecret;
  }

  private async trade(
    req: IncomingMessage,
    json: (status: number, value: unknown) => void
  ): Promise<void> {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    await once(req, "end");
    const form = new URLSearchParams(Buffer.concat(chunks).toString("utf-8"));
    if (!this.known(req, form)) {
      json(401, { error: "invalid_client" });
      return;
    }
    const code = form.get("code") ?? "";
    const granted = this.codes.get(code);
    this.codes.delete(code);
    const proof = createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url");
    if (
      granted?.challenge !== proof ||
      granted.redirectUri !== form.get("redirect_uri")
    ) {
      json(400, { error: "invalid_grant" });
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    const claims: JWTPayload = {
      aud: this.clientId,
      exp: now + 300,
      iat: now,
      iss: this.issuer,
      nonce: granted.nonce,
      ...(granted.account.email === undefined ? {} : { email_verified: true }),
      ...granted.account,
    };
    json(200, {
      access_token: "fake access token",
      id_token:
        this.lies.token?.() ??
        (await this.sign(this.lies.claims?.(claims) ?? claims)),
      token_type: "Bearer",
    });
  }
}
