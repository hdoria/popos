// A stand-in for OpenAI itself, at its own names: chatgpt.com, auth.openai.com
// and any other a program asks for resolve to this machine, which answers with
// a certificate the test made. So the published Codex goes the way it goes
// with a real account. Runs inside a container with no network, whose resolver
// is 127.0.0.1. Nothing here opens anything.
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { zstdDecompressSync } from "node:zlib";

import { isRecord } from "../../src/core/ai/service";

export interface Asked {
  host: string;
  url: string;
  body: string;
}

// Settings a workspace sends, in TOML: its own, and what it requires.
export interface Workspace {
  config?: string;
  requirements?: string;
  // It fails to say.
  fails?: true;
}

const part = (v: object): string =>
  Buffer.from(JSON.stringify(v)).toString("base64url");

const HOUR = 3600;
const now = (): number => Math.floor(Date.now() / 1000);

function token(plan: string, o: { expires: number; n: number }): string {
  const claims = {
    email: "dona@example.com",
    email_verified: true,
    exp: o.expires,
    "https://api.openai.com/auth": {
      chatgpt_account_id: "account-fixture",
      chatgpt_plan_type: plan,
      chatgpt_user_id: "user-fixture",
      organizations: [{ id: "org-fixture", title: "Casa Fixture" }],
    },
    "https://api.openai.com/profile": { email: "dona@example.com" },
    n: o.n,
    name: "Dona Fixture",
  };
  return `${part({ alg: "none" })}.${part(claims)}.fixture`;
}

// Whether a request comes with a sign-in that is over.
function isOver(authorization: string | undefined): boolean {
  const claims: unknown = JSON.parse(
    Buffer.from(authorization?.split(".")[1] ?? "", "base64url").toString() ||
      "{}"
  );
  return !isRecord(claims) || Number(claims.exp ?? 0) < now();
}

const layers = (contents: string | undefined): object[] =>
  contents === undefined ? [] : [{ contents, id: "fixture", name: "Casa" }];

async function bodyOf(req: IncomingMessage): Promise<string> {
  const pieces: Buffer[] = [];
  for await (const piece of req as AsyncIterable<Buffer>) {
    pieces.push(piece);
  }
  const raw = Buffer.concat(pieces);
  return (
    req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw
  ).toString("utf-8");
}

function answers(res: ServerResponse, text: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const say = (type: string, more: object): void => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
  };
  say("response.created", { response: { id: "resp_1" } });
  say("response.output_item.done", {
    item: {
      content: [{ text, type: "output_text" }],
      id: "msg_1",
      role: "assistant",
      type: "message",
    },
    output_index: 0,
  });
  say("response.completed", {
    response: {
      id: "resp_1",
      usage: { input_tokens: 10, output_tokens: 7, total_tokens: 17 },
    },
  });
  res.end();
}

export class FakeOpenAi {
  readonly asked: Asked[] = [];
  readonly names = new Set<string>();
  workspace: Workspace = {};
  // The plan of whoever allows the access at the page. Nobody, when unset.
  allows: string | undefined;
  // How it answers when asked for a code to sign in with.
  codes = 200;
  // How long its answer takes once it gave a sign-in, or renewed one and no
  // longer takes the old.
  giving = 0;
  // The one token it renews, and how many times it did.
  private renews = "R0";
  renewed = 0;

  // `certificate`: a folder with leaf.pem and leaf.key.
  async listen(certificate: string): Promise<void> {
    const names = createSocket("udp4");
    names.on("message", (question, from) => {
      names.send(this.resolved(question), from.port, from.address);
    });
    names.bind(53, "127.0.0.1");
    await once(names, "listening");
    const server = createServer(
      {
        cert: readFileSync(path.join(certificate, "leaf.pem")),
        key: readFileSync(path.join(certificate, "leaf.key")),
      },
      (req, res) => {
        void this.serve(req, res);
      }
    );
    server.on("upgrade", (_req, socket) => {
      socket.end("HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\n\r\n");
    });
    server.listen(443, "127.0.0.1");
    await once(server, "listening");
  }

  // Leaves `folder` as a person's sign-in would.
  seed(folder: string, plan: string, o: { expired?: true } = {}): void {
    mkdirSync(folder, { mode: 0o700, recursive: true });
    const expires = o.expired === true ? now() - HOUR : now() + 24 * HOUR;
    const signed = token(plan, { expires, n: 0 });
    this.renews = "R0";
    writeFileSync(
      path.join(folder, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        last_refresh: new Date().toISOString(),
        tokens: {
          access_token: signed,
          account_id: "account-fixture",
          id_token: signed,
          refresh_token: this.renews,
        },
      }),
      { mode: 0o600 }
    );
  }

  // What it was sent for the model.
  get conversations(): string[] {
    return this.asked
      .filter((a) => /\/responses(?:\?|$)/u.test(a.url))
      .map((a) => a.body);
  }

  private resolved(question: Buffer): Buffer {
    const labels: string[] = [];
    let at = 12;
    for (let size = question[at] ?? 0; size > 0; size = question[at] ?? 0) {
      labels.push(question.subarray(at + 1, at + 1 + size).toString());
      at += size + 1;
    }
    this.names.add(labels.join("."));
    // IPv4 alone.
    const known = question.readUInt16BE(at + 1) === 1;
    const head = Buffer.from(question.subarray(0, 12));
    head.writeUInt16BE(0x81_80, 2);
    head.writeUInt16BE(1, 4);
    head.writeUInt16BE(known ? 1 : 0, 6);
    head.writeUInt32BE(0, 8);
    const here = [0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, 127, 0, 0, 1];
    return Buffer.concat([
      head,
      question.subarray(12, at + 5),
      Buffer.from(known ? here : []),
    ]);
  }

  private async serve(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const body = await bodyOf(req);
    const url = req.url ?? "";
    this.asked.push({ body, host: req.headers.host ?? "", url });
    if (
      req.method === "POST" &&
      !isOver(req.headers.authorization) &&
      /\/responses(?:\?|$)/u.test(url)
    ) {
      answers(res, "Hi!");
      return;
    }
    const [status, said] = await this.reply(url, body);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(said));
  }

  private async reply(url: string, body: string): Promise<[number, object]> {
    if (url.includes("/config/bundle")) {
      const { config, fails, requirements } = this.workspace;
      return fails === true
        ? [500, {}]
        : [
            200,
            {
              config_toml: { enterprise_managed: layers(config) },
              requirements_toml: { enterprise_managed: layers(requirements) },
            },
          ];
    }
    if (url.includes("/accounts/check")) {
      const id = "account-fixture";
      return [
        200,
        {
          account_ordering: [id],
          accounts: [
            {
              account_routing_override: "NO_CONSTRAINT",
              id,
              name: null,
              plan_type: "plus",
              structure: "personal",
              workspace_backend_origin: "https://chatgpt.com",
            },
          ],
          default_account_id: id,
        },
      ];
    }
    if (url.endsWith("/deviceauth/usercode")) {
      return [
        this.codes,
        { device_auth_id: "d", interval: "1", user_code: "ABCD-12345" },
      ];
    }
    if (url.endsWith("/deviceauth/token")) {
      return this.allows === undefined
        ? [403, {}]
        : [
            200,
            {
              authorization_code: "code",
              code_challenge: "c",
              code_verifier: "v",
            },
          ];
    }
    if (url.endsWith("/oauth/token")) {
      const given = body.includes("authorization_code")
        ? this.tokens(this.allows ?? "plus")
        : this.renew(body);
      await delay(this.giving);
      return given === undefined
        ? [401, { error: { code: "refresh_token_reused" } }]
        : [200, given];
    }
    if (url.endsWith("/oauth/revoke")) {
      return [200, {}];
    }
    return url.includes("/responses")
      ? [401, { error: { code: "token_expired" } }]
      : [404, { detail: "Not Found" }];
  }

  // Each is good once: the one it gives takes its place.
  private renew(body: string): object | undefined {
    const given: unknown = JSON.parse(body);
    if (!isRecord(given) || given.refresh_token !== this.renews) {
      return undefined;
    }
    this.renewed += 1;
    return this.tokens("plus");
  }

  private tokens(plan: string): object {
    this.renews = `R${this.renewed}-${plan}`;
    const signed = token(plan, {
      expires: now() + 24 * HOUR,
      n: this.renewed + 1,
    });
    return {
      access_token: signed,
      id_token: signed,
      refresh_token: this.renews,
    };
  }
}
