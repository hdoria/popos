// The published Codex, signed in to a made-up ChatGPT account, in the server's
// container and with a stand-in for OpenAI at its own names (chatgpt.com and
// auth.openai.com): what a workspace sends, a sign-in from its page to its
// record, one renewed as its reply is stopped. Needs Docker and openssl, and
// runs only with CONFINED_PROOF=1 and CODEX_PROGRAM, the path of the published
// program for Linux.
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { certificates } from "./helpers/certificates";
import { serverContainer } from "./helpers/server-container";
import type { ServerContainer } from "./helpers/server-container";

const { CODEX_PROGRAM: codex = "", CONFINED_PROOF: proof } = process.env;

const NAMES = [
  "chatgpt.com",
  "*.chatgpt.com",
  "openai.com",
  "*.openai.com",
  "*.example",
];

describe.skipIf(proof !== "1" || codex === "")(
  "the published Codex and OpenAI's own addresses",
  () => {
    let container: ServerContainer | undefined;
    const inside = (how: string): unknown =>
      JSON.parse(
        container?.run(
          [how],
          [
            "--volume",
            `${codex}:/program:ro`,
            "--volume",
            `${container?.dir}/resolv.conf:/etc/resolv.conf:ro`,
          ]
        ) ?? "null"
      );

    beforeAll(async () => {
      container = await serverContainer("codex-official-driver.ts");
      certificates(container.dir, NAMES);
    }, 60_000);

    afterAll(() => {
      container?.close();
    });

    it("sends nothing through an account whose workspace sets how it runs", () => {
      // Nor asks the addresses it names, of which each would be told the
      // account's credential before Codex says that they were sent.
      const nothing = { ran: false, sent: 0, strangers: [] };
      expect(inside("workspace")).toStrictEqual({
        address: { ...nothing, answer: "managed", bundle: true },
        business: { ...nothing, answer: "answered", bundle: true, sent: 1 },
        hook: { ...nothing, answer: "managed", bundle: true },
        model: { ...nothing, answer: "managed", bundle: true },
        otel: { ...nothing, answer: "managed", bundle: true },
        // One person's own plan is sent none.
        plus: { ...nothing, answer: "answered", bundle: false, sent: 1 },
        region: { answer: "answered", there: true },
        silent: { ...nothing, answer: "unavailable", bundle: true },
      });
    }, 180_000);

    it("signs in at the page, and refuses there what could never answer", () => {
      const refused = { kept: 0, left: "declined", revoked: 0 };
      expect(inside("signIn")).toMatchObject({
        403: refused,
        404: refused,
        500: refused,
        answer: "answered",
        business: { kept: 1, left: "done", revoked: 0 },
        managed: { kept: 0, left: "managed", revoked: 1 },
        named: { kept: 0, left: "managed", revoked: 1, strangers: [] },
        plus: { kept: 1, left: "done", revoked: 0 },
      });
    }, 180_000);

    // Codex leaves with 0 when it is ended, whatever it was doing.
    it("keeps nothing of a sign-in given up while it was being made", () => {
      expect(inside("stopped")).toStrictEqual({
        giving: { recorded: false, revoked: 0 },
        written: { recorded: false, revoked: 1 },
      });
    }, 180_000);

    it("runs with nothing a call before it left in the folder", () => {
      expect(inside("planted")).toStrictEqual({
        answer: "answered",
        left: [],
        planted: false,
        sent: 1,
        strangers: [],
      });
    }, 180_000);

    it("keeps a sign-in it was renewing when its reply was stopped", () => {
      const kept = {
        first: "unavailable",
        next: "answered",
        // The person waits for nothing of it.
        prompt: true,
        renewed: 1,
      };
      expect(inside("renewal")).toStrictEqual({
        // OpenAI refused it once the model was asked.
        asked: kept,
        // The same, after an answer that broke off.
        broken: kept,
        expired: kept,
      });
    }, 180_000);

    it("keeps a sign-in it was renewing when its call ended before it was sent", () => {
      const kept = {
        first: "unavailable",
        next: "answered",
        renewed: 1,
        sent: 0,
      };
      expect(inside("unsent")).toStrictEqual({
        cancelled: kept,
        refused: kept,
      });
    }, 180_000);

    it("tells the words of an answer as the published program writes it, and not what it says of its work", () => {
      expect(inside("words")).toStrictEqual({
        said: "Good morning",
        told: ["Good ", "Good morning"],
      });
    }, 180_000);
  }
);
