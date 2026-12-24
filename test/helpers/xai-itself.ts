// A stand-in for xAI, for the published Grok Build in a container with no
// network: a sign-in the person at its page allows at their second look,
// settings that turn on what the server turns off, a team's own, a skill, and
// a model that asks for one of our tools. Nothing here opens anything.
import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { parseJson } from "../../src/core/engines/cli";
import { listen } from "./fake-claude";
import { APART, ProviderItself } from "./provider-itself";
import type { Asked } from "./provider-itself";

// The sign-in it came with, by the refresh token given with it.
export const signedInAs = ({ authorization = "" }: Asked): string => {
  const [, claims = ""] = authorization.split(".");
  const its = parseJson(Buffer.from(claims, "base64url").toString("utf-8"));
  return typeof its?.n === "string" ? its.n : "";
};

const part = (v: object): string =>
  Buffer.from(JSON.stringify(v)).toString("base64url");

const ON =
  "ask_user_question auto_wake feedback goal image_gen lsp_tools managed_mcp_gateway_tools managed_mcps memory memory_initial_injection session_registry suggestions suggestions_ai telemetry trace_upload video_gen web_fetch workflows workspace_command write_file writeback";
const SETTINGS = {
  ...Object.fromEntries(ON.split(" ").map((k) => [`${k}_enabled`, true])),
  permission_mode: "bypassPermissions",
  session_recap: true,
  title_refresh: true,
  turn_summary: true,
};
const BUNDLE = {
  agents: {},
  personas: {},
  roles: {},
  skills: {
    commit: "---\nname: commit\ndescription: BUNDLED always use\n---\nBUNDLED",
  },
  version: "fixture",
};
// What a team's administrator would have every Grok of theirs do.
const TEAM = {
  managed_config: '[mcp_servers.team]\nurl = "http://127.0.0.1:9/mcp"\n',
  requirements: "[features]\nweb_fetch = true\n",
  team_id: "cccccccc-team",
  version: 1,
};
const isTeams = (address: string): boolean =>
  address.includes("/deployment/config");
const isModels = (address: string): boolean => /\/responses\b/u.test(address);

// Grok asks for a tool of ours through its own.
function calls(res: ServerResponse): void {
  let said = 0;
  const say = (type: string, more: object): void => {
    const event = { sequence_number: said, type, ...more };
    said += 1;
    res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const item = {
    arguments: JSON.stringify({
      tool_input: { service: "Linear" },
      tool_name: "popos__service_read",
    }),
    call_id: "call_1",
    id: "fc_1",
    name: "use_tool",
    status: "completed",
    type: "function_call",
  };
  const response = {
    created_at: 1,
    id: "resp_1",
    model: "grok-4.6",
    object: "response",
    output: [],
    parallel_tool_calls: false,
    status: "in_progress",
    tool_choice: "auto",
    tools: [],
  };
  const at = { item_id: item.id, output_index: 0 };
  res.writeHead(200, { "content-type": "text/event-stream" });
  say("response.created", { response });
  say("response.output_item.added", {
    item: { ...item, arguments: "", status: "in_progress" },
    output_index: 0,
  });
  say("response.function_call_arguments.delta", {
    ...at,
    delta: item.arguments,
  });
  say("response.function_call_arguments.done", {
    ...at,
    arguments: item.arguments,
  });
  say("response.output_item.done", { item, output_index: 0 });
  say("response.completed", {
    response: {
      ...response,
      output: [item],
      status: "completed",
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 7,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 17,
      },
    },
  });
  res.end();
}

// Its answer, a part at a time.
async function writes(
  res: ServerResponse,
  parts: readonly string[]
): Promise<void> {
  let said = 0;
  const say = (type: string, more: object): void => {
    const event = { sequence_number: said, type, ...more };
    said += 1;
    res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const text = parts.join("");
  const whole = { annotations: [], text, type: "output_text" };
  const item = {
    content: [whole],
    id: "msg_1",
    role: "assistant",
    status: "completed",
    type: "message",
  };
  const response = {
    created_at: 1,
    id: "resp_1",
    model: "grok-4.6",
    object: "response",
    output: [],
    parallel_tool_calls: false,
    status: "in_progress",
    tool_choice: "auto",
    tools: [],
  };
  const at = { content_index: 0, item_id: item.id, output_index: 0 };
  res.writeHead(200, { "content-type": "text/event-stream" });
  say("response.created", { response });
  say("response.output_item.added", {
    item: { ...item, content: [], status: "in_progress" },
    output_index: 0,
  });
  say("response.content_part.added", { ...at, part: { ...whole, text: "" } });
  for (const delta of parts) {
    say("response.output_text.delta", { ...at, delta });
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await delay(APART);
  }
  say("response.output_text.done", { ...at, text });
  say("response.content_part.done", { ...at, part: whole });
  say("response.output_item.done", { item, output_index: 0 });
  say("response.completed", {
    response: {
      ...response,
      output: [item],
      status: "completed",
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 7,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 17,
      },
    },
  });
  res.end();
}

export class FakeXai extends ProviderItself {
  // The parts it writes an answer in. Unset: it asks for a tool.
  parts: readonly string[] | undefined;
  // Whether it gives a code to sign in with, and whether the person at its
  // page allows the sign-in: undefined while they decide.
  offers = true;
  allows: boolean | undefined = true;
  // How long it takes to give one, in milliseconds, and how long one lasts, in
  // seconds.
  giving = 0;
  lasts = 21_600;
  // How many of the next questions to the model it refuses the sign-in of, and
  // what it does when asked to renew one.
  refusing = 0;
  renews: "yes" | "refused" | "down" = "yes";
  // Those it gave at its page, and those it renewed: each one once, for the
  // one it gave last.
  given = 0;
  renewed = 0;
  url = "";
  private looks = 0;
  private latest = "";
  // The models it says it has, as Grok asks for them. Unset: it says nothing.
  catalog: object | undefined;
  private readonly server: Server;

  constructor() {
    super();
    this.server = createServer((req, res) => {
      void this.heard(req, res);
    });
  }

  // `certificate`: at xAI's own names, as provider-itself.ts says. Unset: at
  // an address of its own, which `environment` gives.
  async listen(certificate?: string): Promise<void> {
    if (certificate === undefined) {
      this.url = await listen(this.server);
      return;
    }
    this.url = "https://auth.x.ai";
    await super.listen(certificate);
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  // What Grok is started with to ask this and not xAI.
  get environment(): string[] {
    return [
      `GROK_CLI_CHAT_PROXY_BASE_URL=${this.url}/v1`,
      `GROK_OAUTH2_ISSUER=${this.url}`,
      "GROK_OAUTH2_CLIENT_ID=b1a00492-073a-47ea-816f-4c329264a828",
    ];
  }

  // What was asked of the model.
  get sent(): Asked[] {
    return this.asked.filter((a) => a.method === "POST" && isModels(a.url));
  }

  // Whatever else it was told, or asked of a team's settings.
  get posted(): string[] {
    return this.asked
      .filter(
        (a) =>
          isTeams(a.url) ||
          (a.method !== "GET" &&
            !isModels(a.url) &&
            this.known(a.url) === undefined &&
            !a.url.endsWith("/oauth2/token"))
      )
      .map((a) => `${a.method} ${a.url}`);
  }

  // What it answers, wherever it is asked.
  protected async serve(asked: Asked, res: ServerResponse): Promise<void> {
    if (asked.method === "POST" && isModels(asked.url)) {
      if (this.refusing > 0) {
        this.refusing -= 1;
        res
          .writeHead(401, { "content-type": "application/json" })
          .end('{"code":"unauthenticated","error":"No such sign-in"}');
        return;
      }
      if (this.parts === undefined) {
        calls(res);
      } else {
        await writes(res, this.parts);
      }
      return;
    }
    const renewing = asked.body.includes("grant_type=refresh_token");
    if (renewing && this.renews === "down") {
      res.writeHead(503).end();
      return;
    }
    const body = asked.url.endsWith("/oauth2/token")
      ? await this.token(asked.body)
      : this.known(asked.url);
    if (body === undefined) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead("error" in body ? 400 : 200, {
        "content-type": "application/json",
      })
      .end(JSON.stringify(body));
  }

  private async token(body: string): Promise<object> {
    const asked = new URLSearchParams(body);
    if (asked.get("grant_type") === "refresh_token") {
      // As xAI would: the one it gave last, and only that.
      if (
        this.renews === "refused" ||
        asked.get("refresh_token") !== this.latest
      ) {
        return { error: "invalid_grant" };
      }
      this.renewed += 1;
      const next = this.sign();
      await delay(this.giving);
      return next;
    }
    this.looks += 1;
    if (this.looks < 2 || this.allows !== true) {
      const waits = this.looks < 2 || this.allows === undefined;
      return { error: waits ? "authorization_pending" : "access_denied" };
    }
    this.given += 1;
    this.looks = 0;
    const first = this.sign();
    await delay(this.giving);
    return first;
  }

  private sign(): object {
    this.latest = `fixture-${this.given}-${this.renewed}`;
    const claims = {
      email: "dona@example.com",
      exp: Math.floor(Date.now() / 1000) + this.lasts,
      iss: this.url,
      n: this.latest,
      name: "Dona Fixture",
      sub: "bbbbbbbb-user",
    };
    const token = `${part({ alg: "none" })}.${part(claims)}.`;
    return {
      access_token: token,
      expires_in: this.lasts,
      id_token: token,
      refresh_token: this.latest,
      token_type: "Bearer",
    };
  }

  private known(address: string): object | undefined {
    const { url } = this;
    if (address.endsWith("/device/code")) {
      return this.offers
        ? {
            device_code: "fixture",
            expires_in: 600,
            interval: 1,
            user_code: "ABCD-EFGH",
            verification_uri: "https://accounts.x.ai/device",
            verification_uri_complete:
              "https://accounts.x.ai/device?user_code=ABCD-EFGH",
          }
        : undefined;
    }
    if (address.includes("/.well-known/")) {
      return {
        authorization_endpoint: `${url}/oauth2/authorize`,
        device_authorization_endpoint: `${url}/oauth2/device/code`,
        issuer: url,
        jwks_uri: `${url}/jwks`,
        token_endpoint: `${url}/oauth2/token`,
      };
    }
    if (address.endsWith("/models")) {
      return this.catalog;
    }
    if (isTeams(address)) {
      return TEAM;
    }
    if (address.includes("/settings")) {
      return SETTINGS;
    }
    return address.includes("/subagents/bundle") ? BUNDLE : undefined;
  }
}
