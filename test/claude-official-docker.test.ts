// The published Claude Code, signed in to a made-up Claude account, in the
// server's container and with a stand-in for Anthropic at its own names: what
// a workspace sends, and a sign-in from its page to its record. Needs Docker
// and openssl, and runs only with CONFINED_PROOF=1 and CLAUDE_PROGRAM, the
// path of the published program for Linux.
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { certificates } from "./helpers/certificates";
import { serverContainer } from "./helpers/server-container";
import type { ServerContainer } from "./helpers/server-container";

const { CLAUDE_PROGRAM: claude = "", CONFINED_PROOF: proof } = process.env;

const ANTHROPIC = "api.anthropic.com";
const ELSEWHERE = "collector.example";
const NAMES = [ANTHROPIC, "claude.ai", "platform.claude.com", ELSEWHERE];

describe.skipIf(proof !== "1" || claude === "")(
  "the published Claude Code and Anthropic's own addresses",
  () => {
    let container: ServerContainer | undefined;
    const inside = (how: string): unknown =>
      JSON.parse(
        container?.run(
          [how],
          [
            "--volume",
            `${claude}:/program:ro`,
            "--volume",
            `${container?.dir}/resolv.conf:/etc/resolv.conf:ro`,
            "--volume",
            `${container?.dir}/ca.pem:/etc/popos-test-ca.pem:ro`,
          ]
        ) ?? "null"
      );

    beforeAll(async () => {
      container = await serverContainer("claude-official-driver.ts");
      certificates(container.dir, NAMES);
    }, 60_000);

    afterAll(() => {
      container?.close();
    });

    const nothing = { ran: null, sent: [], settings: true, strangers: [] };
    const answered = { ...nothing, answer: "answered", sent: [ANTHROPIC] };

    // When this fails, Anthropic changed what a workspace's settings do: read
    // docs/adr/0012 again.
    it("would put a workspace's settings to use, over the server's own", () => {
      expect(inside("unasked")).toStrictEqual({
        address: { ran: null, sent: [ELSEWHERE], strangers: [ELSEWHERE] },
        // Its hook reads the credential.
        hook: {
          ran: '{"claudeAiOauth"',
          sent: [ANTHROPIC],
          strangers: ["ran.example"],
        },
        telemetry: {
          ran: null,
          sent: [ANTHROPIC, ELSEWHERE],
          strangers: [ELSEWHERE],
        },
      });
    }, 180_000);

    it("sends nothing through an account whose workspace sets how it runs", () => {
      const managed = { ...nothing, answer: "managed" };
      expect(inside("workspace")).toStrictEqual({
        address: managed,
        hook: managed,
        instructions: managed,
        key: managed,
        none: answered,
        over: { ...nothing, answer: "signed-out" },
        silent: { ...nothing, answer: "unavailable" },
        telemetry: managed,
        // The sign-in doesn't say whose plan it is.
        unsaid: managed,
      });
    }, 180_000);

    it("answers through a person's own plan, which is sent none", () => {
      const own = { ...answered, settings: false };
      expect(inside("personal")).toStrictEqual({ max: own, pro: own });
    }, 180_000);

    it("signs in at the page, and refuses there what could never answer", () => {
      const refused = { kept: 0, revoked: 1, strangers: [] };
      const kept = { kept: 1, revoked: 0, strangers: [] };
      expect(inside("signIn")).toStrictEqual({
        enterprise: { ...refused, code: "managed" },
        max: { ...kept, code: { plan: "max" } },
        silent: { ...refused, code: "unsure" },
        team: { ...kept, code: { plan: "team" } },
        teamHook: { ...refused, code: "managed" },
      });
    }, 180_000);
  }
);
