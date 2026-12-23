// A stand-in for Anthropic itself, for the published Claude Code:
// api.anthropic.com and platform.claude.com (provider-itself.ts).
import { mkdirSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";

import { ProviderItself } from "./provider-itself";
import type { Asked } from "./provider-itself";

export type Plan = "enterprise" | "max" | "pro" | "team";

const HOURS = 3_600_000;
const ACCOUNT = "aaaaaaaa-0000-4000-8000-000000000001";
const ORGANIZATION = "bbbbbbbb-0000-4000-8000-000000000002";
const EMAIL = "dona@example.com";
const NAME = "Casa Fixture";
const SCOPES = ["user:inference", "user:profile"];

// Leaves `folder` as a person's own sign-in would (2.1.356), for one nobody
// is. With no plan, it doesn't say whose it is.
export function signedInFolder(folder: string, plan?: Plan): void {
  mkdirSync(folder, { mode: 0o700, recursive: true });
  const files = {
    ".claude.json": {
      hasCompletedOnboarding: true,
      oauthAccount: {
        accountUuid: ACCOUNT,
        displayName: "Dona Fixture",
        emailAddress: EMAIL,
        organizationName: NAME,
        organizationUuid: ORGANIZATION,
      },
    },
    ".credentials.json": {
      claudeAiOauth: {
        accessToken: "not-a-token",
        expiresAt: Date.now() + 8 * HOURS,
        refreshToken: "not-a-token-either",
        scopes: SCOPES,
        ...(plan === undefined ? {} : { subscriptionType: plan }),
      },
    },
  };
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(path.join(folder, name), JSON.stringify(value), {
      mode: 0o600,
    });
  }
}

function answers(res: ServerResponse): void {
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
  say("content_block_delta", {
    delta: { text: "Hi!", type: "text_delta" },
    index: 0,
  });
  say("content_block_stop", { index: 0 });
  say("message_delta", {
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 7 },
  });
  say("message_stop");
  res.end();
}

export class FakeAnthropic extends ProviderItself {
  // Of whoever is signed in.
  plan: Plan = "max";
  // The settings the workspace sends. None when unset, and null when it fails
  // to say.
  settings: object | null | undefined;
  // It takes no sign-in any more.
  over = false;

  protected async serve(
    { host, method, url }: Asked,
    res: ServerResponse
  ): Promise<void> {
    if (!this.over && method === "POST" && url.startsWith("/v1/messages")) {
      answers(res);
      return;
    }
    const [status, said] = this.reply(`${host}${url.split("?")[0]}`);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(said));
    await Promise.resolve();
  }

  private reply(asked: string): [number, object] {
    if (this.over) {
      return asked.endsWith("/v1/oauth/token")
        ? [400, { error: "invalid_grant" }]
        : [401, { error: { type: "authentication_error" }, type: "error" }];
    }
    switch (asked) {
      case "api.anthropic.com/api/claude_code/settings": {
        if (this.settings === null) {
          return [500, {}];
        }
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
              name: NAME,
              organization_type: `claude_${this.plan}`,
              uuid: ORGANIZATION,
            },
          },
        ];
      }
      case "platform.claude.com/v1/oauth/token": {
        return [
          200,
          {
            access_token: "not-a-token",
            account: { email_address: EMAIL, uuid: ACCOUNT },
            expires_in: 28_800,
            organization: { name: NAME, uuid: ORGANIZATION },
            refresh_token: "not-a-token-either",
            scope: SCOPES.join(" "),
            token_type: "Bearer",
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
}
