// A stand-in for Anthropic itself, for the published Claude Code:
// api.anthropic.com and platform.claude.com (provider-itself.ts).
import { mkdirSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { isRecord } from "../../src/core/ai/service";
import { APART, ProviderItself } from "./provider-itself";
import type { Asked } from "./provider-itself";

export type Plan = "enterprise" | "max" | "pro" | "team";

const HOURS = 3_600_000;
const SETTINGS = "/api/claude_code/settings";
// The most a sign-out waits for them to be asked for.
const SETTINGS_MS = 5000;
const ACCOUNT = "aaaaaaaa-0000-4000-8000-000000000001";
const ORGANIZATION = "bbbbbbbb-0000-4000-8000-000000000002";
const EMAIL = "dona@example.com";
const BILLED = {
  billing_type: "stripe_subscription",
  has_extra_usage_enabled: false,
  rate_limit_tier: "default_claude_max_5x",
  seat_tier: null,
  subscription_created_at: "2026-01-01T00:00:00Z",
  subscription_status: "active",
};
const SCOPES = ["user:inference", "user:profile"];

interface Tokens {
  access: string;
  refresh: string;
}

const FIRST: Tokens = { access: "ACCESS-0", refresh: "REFRESH-0" };

// Leaves `folder` as a sign-in would (2.1.356), for one nobody is, with the
// plan it was made with. Undefined: it doesn't say.
export function signedInFolder(
  folder: string,
  plan: unknown,
  o: { expired?: true } = {}
): void {
  mkdirSync(folder, { mode: 0o700, recursive: true });
  const credential = {
    claudeAiOauth: {
      accessToken: FIRST.access,
      expiresAt: Date.now() + (o.expired === true ? -1 : 8) * HOURS,
      refreshToken: FIRST.refresh,
      scopes: SCOPES,
      subscriptionType: plan,
    },
  };
  writeFileSync(
    path.join(folder, ".credentials.json"),
    JSON.stringify(credential),
    { mode: 0o600 }
  );
}

async function answers(
  res: ServerResponse,
  parts: readonly string[]
): Promise<void> {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const say = (type: string, more: object = {}): void => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
  };
  say("message_start", {
    message: {
      content: [],
      id: "msg_1",
      model: "claude-sonnet-5-6",
      role: "assistant",
      stop_reason: null,
      stop_sequence: null,
      type: "message",
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  });
  say("content_block_start", {
    content_block: { text: "", type: "text" },
    index: 0,
  });
  for (const [i, text] of parts.entries()) {
    if (i > 0) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await delay(APART);
    }
    say("content_block_delta", {
      delta: { text, type: "text_delta" },
      index: 0,
    });
  }
  say("content_block_stop", { index: 0 });
  say("message_delta", {
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 7 },
  });
  say("message_stop");
  res.end();
}

// What it answers in place of what it would, by how the address ends.
export type Fails = Readonly<Record<string, number | "cut">>;

export class FakeAnthropic extends ProviderItself {
  // Of whoever is signed in, today.
  plan: Plan = "max";
  // How the workspace calls itself.
  named = "Casa Fixture";
  // The settings the workspace sends. None when unset.
  settings: object | undefined;
  // It takes no sign-in any more.
  over = false;
  fails: Fails = {};
  // The parts it writes its answer in.
  parts: readonly string[] = ["Hi!"];
  // How long the model takes.
  thinks = 0;
  // How long its answer takes once it renewed a sign-in and no longer takes the
  // old, and how many times it did.
  giving = 0;
  renewed = 0;
  // How long a sign-out waits for its answer once the program was given the
  // workspace's settings. It asks for both at once and does what the settings
  // say only when it has them: an answer that comes first is a sign-out without
  // them. Undefined: it waits for nothing.
  settles: number | undefined;
  // Those it takes. A refresh token is good once.
  private tokens = FIRST;

  // As if nobody had asked it anything, with the sign-in of `signedInFolder`.
  forget(): void {
    this.asked.length = 0;
    this.names.clear();
    this.tokens = FIRST;
    this.renewed = 0;
    this.over = false;
    this.fails = {};
    this.thinks = 0;
    this.parts = ["Hi!"];
    this.giving = 0;
    this.settles = undefined;
    this.named = "Casa Fixture";
    this.settings = undefined;
  }

  // It takes the access token no more, though its time is not over.
  revoke(): void {
    this.tokens = { ...this.tokens, access: "ANOTHER" };
  }

  protected async serve(
    { authorization, body, host, method, url }: Asked,
    res: ServerResponse
  ): Promise<void> {
    const where = `${host}${url.split("?")[0]}`;
    if (this.settles !== undefined && where.endsWith("/revoke")) {
      await this.settled(this.settles);
    }
    const fails = Object.entries(this.fails).find(([end]) =>
      where.endsWith(end)
    )?.[1];
    if (fails === "cut") {
      res.destroy();
      return;
    }
    const known = authorization === `Bearer ${this.tokens.access}`;
    const asks = method === "POST" && url.startsWith("/v1/messages");
    if (asks && known && !this.over && fails === undefined) {
      await delay(this.thinks);
      await answers(res, this.parts);
      return;
    }
    const [status, said] =
      fails === undefined ? this.reply(where, body) : [fails, {}];
    if (status === 200 && body.includes('"grant_type":"refresh_token"')) {
      await delay(this.giving);
    }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(said));
  }

  // Not for ever: a program that never asks for them is still answered.
  private async settled(ms: number): Promise<void> {
    const by = Date.now() + SETTINGS_MS;
    // They are given as they are asked for.
    const given = (): boolean =>
      this.asked.some((a) => a.url.split("?")[0] === SETTINGS);
    while (!given() && Date.now() < by) {
      // oxlint-disable-next-line no-await-in-loop -- asks again until it is so
      await delay(5);
    }
    await delay(ms);
  }

  private reply(asked: string, body: string): [number, object] {
    if (asked.endsWith("/v1/oauth/token")) {
      return this.over ? [400, { error: "invalid_grant" }] : this.give(body);
    }
    if (this.over || asked.endsWith("/v1/messages")) {
      return [401, { error: { type: "authentication_error" }, type: "error" }];
    }
    switch (asked) {
      case `api.anthropic.com${SETTINGS}`: {
        return this.settings === undefined
          ? [404, {}]
          : [200, { checksum: "c", settings: this.settings, uuid: "u" }];
      }
      case "api.anthropic.com/api/claude_code/policy_limits": {
        return [200, { restrictions: {} }];
      }
      case "api.anthropic.com/api/oauth/profile": {
        return [
          200,
          {
            account: { email: EMAIL, uuid: ACCOUNT },
            organization: {
              name: this.named,
              organization_type: `claude_${this.plan}`,
              uuid: ORGANIZATION,
              ...BILLED,
            },
          },
        ];
      }
      case "platform.claude.com/v1/oauth/token/revoke": {
        return [200, {}];
      }
      default: {
        return [404, {}];
      }
    }
  }

  private give(body: string): [number, object] {
    const given: unknown = JSON.parse(body);
    if (
      isRecord(given) &&
      given.grant_type === "refresh_token" &&
      given.refresh_token !== this.tokens.refresh
    ) {
      return [400, { error: "invalid_grant" }];
    }
    this.renewed += 1;
    this.tokens = {
      access: `ACCESS-${this.renewed}`,
      refresh: `REFRESH-${this.renewed}`,
    };
    return [
      200,
      {
        access_token: this.tokens.access,
        account: { email_address: EMAIL, uuid: ACCOUNT },
        expires_in: 28_800,
        organization: { name: this.named, uuid: ORGANIZATION },
        refresh_token: this.tokens.refresh,
        scope: SCOPES.join(" "),
        token_type: "Bearer",
      },
    ];
  }
}
