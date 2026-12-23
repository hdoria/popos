// A connector's server made for the tests: MCP over HTTP with the tools the
// test gives it, and the OAuth server that signs people in for it. It keeps
// what it was sent, so a test can say what left this server.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  CallToolRequestSchema,
  JSONRPCRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

export interface FakeTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}
export interface Asked {
  method: string;
  path: string;
  authorization?: string;
  body: string;
  // The MCP method inside the body.
  rpc?: string;
}
export type FakeAnswer = (
  args: Record<string, unknown>,
  res: ServerResponse
) => unknown;

export interface FakeRemote {
  origin: string;
  url: string;
  asked: Asked[];
  // What each call was made with, in order.
  calls: { name: string; args: Record<string, unknown> }[];
  tools: FakeTool[];
  // Said with every page of the list, when set.
  nextCursor?: string;
  // Waited for once a list's answer is settled, before it is said.
  beforeList?: () => Promise<void>;
  // How a tool answers; undefined leaves the answer to the handler's `res`.
  answers: Record<string, FakeAnswer>;
  // none: open to anyone. token: this bearer. oauth: a token it gave.
  auth: "none" | "oauth" | { token: string };
  stream: boolean;
  oauth: {
    accessSeconds?: number;
    // Registration on the spot; without it, only the app named here signs in.
    app?: { id: string; secret: string };
    metadata: Record<string, unknown>;
    registered: unknown[];
    // Tokens that work now.
    live: Set<string>;
    refresh: Set<string>;
    tokenAnswer?: { status: number; body: unknown };
  };
  // What a request gets before anything else, when set.
  before?: (req: IncomingMessage, res: ServerResponse) => boolean;
  close: () => Promise<void>;
}

const read = async (req: IncomingMessage): Promise<string> => {
  let text = "";
  for await (const chunk of req) {
    text += String(chunk);
  }
  return text;
};
const json = (
  res: ServerResponse,
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

export const text = (value: string): unknown => ({
  content: [{ text: value, type: "text" }],
});

export function originOf(server: Server): string {
  const at = server.address();
  if (at === null || typeof at === "string") {
    throw new Error("the server is not listening");
  }
  return `http://127.0.0.1:${at.port}`;
}

export async function fakeRemote(
  o: Partial<Pick<FakeRemote, "auth" | "stream" | "tools">> = {}
): Promise<FakeRemote> {
  const codes = new Map<string, URLSearchParams>();
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => {
    server.once("listening", resolve);
  });
  const origin = originOf(server);

  const fake: FakeRemote = {
    answers: {},
    asked: [],
    auth: o.auth ?? "none",
    calls: [],
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => {
        server.close(resolve);
      });
    },
    oauth: {
      live: new Set(),
      metadata: {},
      refresh: new Set(),
      registered: [],
    },
    origin,
    stream: o.stream ?? false,
    tools: o.tools ?? [],
    url: `${origin}/mcp`,
  };

  const issue = (): Record<string, unknown> => {
    const access = `fake-access-${randomUUID()}`;
    const refresh = `fake-refresh-${randomUUID()}`;
    fake.oauth.live.add(access);
    fake.oauth.refresh.add(refresh);
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      ...(fake.oauth.accessSeconds === undefined
        ? {}
        : { expires_in: fake.oauth.accessSeconds }),
    };
  };

  const token = (
    form: URLSearchParams,
    authorization: string | undefined,
    res: ServerResponse
  ): void => {
    const { app, tokenAnswer } = fake.oauth;
    if (tokenAnswer) {
      json(res, tokenAnswer.body, tokenAnswer.status);
      return;
    }
    const refused = (error: string): void => {
      json(res, { error, error_description: "no" }, 400);
    };
    const basic = `Basic ${Buffer.from(`${app?.id}:${app?.secret}`).toString("base64")}`;
    if (app && authorization !== basic) {
      refused("invalid_client");
      return;
    }
    if (form.get("grant_type") === "refresh_token") {
      const old = form.get("refresh_token") ?? "";
      if (!fake.oauth.refresh.delete(old)) {
        refused("invalid_grant");
        return;
      }
      json(res, issue());
      return;
    }
    const code = form.get("code") ?? "";
    const asked = codes.get(code);
    codes.delete(code);
    const proof = createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url");
    if (
      asked?.get("code_challenge") !== proof ||
      asked.get("redirect_uri") !== form.get("redirect_uri") ||
      asked.get("resource") !== form.get("resource")
    ) {
      refused("invalid_grant");
      return;
    }
    json(res, issue());
  };

  const oauth = (
    at: URL,
    body: string,
    authorization: string | undefined,
    res: ServerResponse
  ): boolean => {
    if (at.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      json(res, {
        authorization_servers: [origin],
        resource: fake.url,
        scopes_supported: ["read", "write"],
      });
    } else if (at.pathname === "/.well-known/oauth-authorization-server") {
      json(res, {
        authorization_endpoint: `${origin}/authorize`,
        authorization_response_iss_parameter_supported: true,
        code_challenge_methods_supported: ["S256"],
        issuer: origin,
        response_types_supported: ["code"],
        token_endpoint: `${origin}/token`,
        ...(fake.oauth.app
          ? {}
          : { registration_endpoint: `${origin}/register` }),
        ...fake.oauth.metadata,
      });
    } else if (at.pathname === "/register") {
      const wanted = OAuthClientMetadataSchema.parse(JSON.parse(body));
      fake.oauth.registered.push(wanted);
      json(res, { client_id: "fake-client", ...wanted }, 201);
    } else if (at.pathname === "/authorize") {
      const code = `fake-code-${randomUUID()}`;
      codes.set(code, at.searchParams);
      const back = new URL(at.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", at.searchParams.get("state") ?? "");
      back.searchParams.set("iss", origin);
      res.writeHead(302, { location: back.href });
      res.end();
    } else if (at.pathname === "/token") {
      token(new URLSearchParams(body), authorization, res);
    } else {
      return false;
    }
    return true;
  };

  const signedIn = (authorization: string | undefined): boolean => {
    if (fake.auth === "none") {
      return true;
    }
    const bearer = authorization?.replace("Bearer ", "") ?? "";
    return fake.auth === "oauth"
      ? fake.oauth.live.has(bearer)
      : bearer === fake.auth.token;
  };

  const mcp = async (body: string, res: ServerResponse): Promise<void> => {
    const message = JSONRPCRequestSchema.safeParse(JSON.parse(body)).data;
    if (message === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    const say = (result: unknown): void => {
      const answer = { id: message.id, jsonrpc: "2.0", result };
      if (fake.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
      } else {
        json(res, answer);
      }
    };
    if (message.method === "initialize") {
      say({
        capabilities: { tools: {} },
        protocolVersion: "2025-06-18",
        serverInfo: { name: "fake", version: "1" },
      });
    } else if (message.method === "tools/list") {
      const tools = fake.tools.map((t) => ({
        inputSchema: { type: "object" },
        ...t,
      }));
      await fake.beforeList?.();
      say({
        tools,
        ...(fake.nextCursor === undefined
          ? {}
          : { nextCursor: fake.nextCursor }),
      });
    } else if (message.method === "tools/call") {
      const { params } = CallToolRequestSchema.parse(message);
      const { arguments: args = {}, name } = params;
      fake.calls.push({ args, name });
      const result = await (fake.answers[name] ?? (() => text(`${name} ran`)))(
        args,
        res
      );
      if (result !== undefined) {
        say(result);
      }
    } else {
      json(res, {
        error: { code: -32_601, message: "unknown method" },
        id: message.id,
        jsonrpc: "2.0",
      });
    }
  };

  server.on("request", (req, res) => {
    const answer = async (): Promise<void> => {
      const body = await read(req);
      const at = new URL(req.url ?? "/", origin);
      const { authorization } = req.headers;
      const rpc = /"method":"(?<method>[^"]+)"/u.exec(body)?.groups?.method;
      fake.asked.push({
        body,
        method: req.method ?? "",
        path: at.pathname + at.search,
        ...(authorization === undefined ? {} : { authorization }),
        ...(rpc === undefined ? {} : { rpc }),
      });
      if (
        fake.before?.(req, res) === true ||
        oauth(at, body, authorization, res)
      ) {
        return;
      }
      if (at.pathname !== "/mcp") {
        json(res, {}, 404);
      } else if (!signedIn(authorization)) {
        json(res, { error: "sign in" }, 401, {
          "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        });
      } else if (req.method === "POST") {
        await mcp(body, res);
      } else {
        res.writeHead(405);
        res.end();
      }
    };
    // The tests close connections on purpose.
    void answer().catch(() => res.destroy());
  });
  return fake;
}
