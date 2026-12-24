// A stand-in for OpenAI itself, for the published Codex: chatgpt.com and
// auth.openai.com (provider-itself.ts).
import { mkdirSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { isRecord } from "../../src/core/ai/service";
import { APART, ProviderItself } from "./provider-itself";
import type { Asked } from "./provider-itself";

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

// Begins to answer, and its connection is lost.
function breaksOff(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const type = "response.output_text.delta";
  const item = { content: [], id: "msg_0", role: "assistant", type: "message" };
  for (const said of [
    { response: { id: "resp_0" }, type: "response.created" },
    { item, output_index: 0, type: "response.output_item.added" },
    { content_index: 0, delta: "H", item_id: "msg_0", output_index: 0, type },
  ]) {
    res.write(`event: ${said.type}\ndata: ${JSON.stringify(said)}\n\n`);
  }
  setTimeout(() => {
    res.destroy();
  }, 200);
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

// Says something of its work, and then the answer a part at a time.
async function writes(
  res: ServerResponse,
  parts: readonly string[]
): Promise<void> {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const say = (type: string, more: object): void => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
  };
  say("response.created", { response: { id: "resp_1" } });
  for (const [at, [phase, said]] of [
    ["commentary", ["Looking"]] as const,
    ["final_answer", parts] as const,
  ].entries()) {
    const item = { id: `msg_${at}`, phase, role: "assistant", type: "message" };
    const where = { item_id: item.id, output_index: at };
    say("response.output_item.added", {
      item: { ...item, content: [] },
      output_index: at,
    });
    for (const delta of said) {
      say("response.output_text.delta", { ...where, content_index: 0, delta });
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await delay(APART);
    }
    say("response.output_item.done", {
      item: {
        ...item,
        content: [{ text: said.join(""), type: "output_text" }],
      },
      output_index: at,
    });
  }
  say("response.completed", {
    response: {
      id: "resp_1",
      usage: { input_tokens: 10, output_tokens: 7, total_tokens: 17 },
    },
  });
  res.end();
}

export class FakeOpenAi extends ProviderItself {
  // The parts it writes its answer in. Unset: whole.
  parts: readonly string[] | undefined;
  workspace: Workspace = {};
  // Where it answers for the account's workspace.
  backend = "https://chatgpt.com";
  // The plan of whoever allows the access at the page. Nobody, when unset.
  allows: string | undefined;
  // How it answers when asked for a code to sign in with.
  codes = 200;
  // How long its answer takes once it gave a sign-in, or renewed one and no
  // longer takes the old.
  giving = 0;
  // How many conversations it refuses, as if their sign-in were over: what a
  // sign-in says of itself doesn't tell. And how many answers break off first.
  refuses = 0;
  breaks = 0;
  // The one token it renews, the one it takes, and how many times it gave
  // others.
  private renews = "R0";
  private takes = "";
  renewed = 0;

  // Leaves `folder` as a person's sign-in would.
  seed(
    folder: string,
    plan: string,
    o: { expired?: true; revoked?: true } = {}
  ): void {
    mkdirSync(folder, { mode: 0o700, recursive: true });
    const expires = o.expired === true ? now() - HOUR : now() + 24 * HOUR;
    const signed = token(plan, { expires, n: 0 });
    this.renews = "R0";
    // One taken back before its time: nothing in the folder says so.
    this.takes = o.revoked === true ? "" : signed;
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

  protected async serve(
    { authorization, body, method, url }: Asked,
    res: ServerResponse
  ): Promise<void> {
    if (
      method === "POST" &&
      !isOver(authorization) &&
      authorization === `Bearer ${this.takes}` &&
      /\/responses(?:\?|$)/u.test(url)
    ) {
      if (this.breaks > 0) {
        this.breaks -= 1;
        breaksOff(res);
        return;
      }
      if (this.refuses === 0) {
        if (this.parts === undefined) {
          answers(res, "Hi!");
        } else {
          await writes(res, this.parts);
        }
        return;
      }
      this.refuses -= 1;
    }
    const [status, said] =
      url.includes("/backend-api/") && authorization !== `Bearer ${this.takes}`
        ? [401, { error: { code: "token_expired" } }]
        : await this.reply(url, body);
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
              workspace_backend_origin: this.backend,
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
    this.takes = signed;
    return {
      access_token: signed,
      id_token: signed,
      refresh_token: this.renews,
    };
  }
}
