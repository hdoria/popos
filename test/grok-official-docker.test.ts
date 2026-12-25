// The published Grok Build, signed in to a made-up account in the server's
// container, with a stand-in for xAI: a sign-in from its page to its record,
// what is left of one given up, and one renewed as its reply is stopped. Needs
// Docker and openssl, and runs only with CONFINED_PROOF=1 and GROK_PROGRAM, the path of
// the published program for Linux. What a call may reach is in
// plan-confined-docker.test.ts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { certificates } from "./helpers/certificates";
import { serverContainer } from "./helpers/server-container";
import type { ServerContainer } from "./helpers/server-container";

const NAMES = ["*.x.ai", "x.ai", "*.grok.com", "grok.com", "collector.example"];

const { CONFINED_PROOF: proof, GROK_PROGRAM: grok = "" } = process.env;

describe.skipIf(proof !== "1" || grok === "")(
  "the published Grok and the sign-ins of an account",
  () => {
    let container: ServerContainer | undefined;
    const inside = (how: string): unknown =>
      JSON.parse(
        container?.run(
          [how],
          [
            "--volume",
            `${grok}:/program:ro`,
            "--volume",
            `${container?.dir}/resolv.conf:/etc/resolv.conf:ro`,
          ]
        ) ?? "null"
      );

    beforeAll(async () => {
      container = await serverContainer("grok-official-driver.ts");
      certificates(container.dir, NAMES);
    }, 60_000);

    afterAll(() => {
      container?.close();
    });

    it("makes one apart, and answers with the one it had until another is recorded", () => {
      expect(inside("signIn")).toStrictEqual({
        denied: { kept: 0, left: "expired" },
        first: { kept: 1, left: "done", after: "with fixture-1-0" },
        givenUp: { recorded: false, after: "with fixture-1-0" },
        meanwhile: { kept: 2, after: "with fixture-1-0" },
        // Asked for a page on this machine instead, which nobody can open.
        noCode: { kept: 0, left: "declined" },
        // Nothing of a team's settings was asked for, nor anything told.
        posted: [],
        same: true,
        second: { kept: 1, left: "done", after: "with fixture-4-0" },
        unrecorded: { kept: 1, left: "expired", after: "with fixture-1-0" },
      });
    }, 180_000);

    // Ended there, it would have used up the old one and lost the new one.
    it("keeps a sign-in it was renewing when its reply was stopped, and sends nothing of it", () => {
      expect(inside("renewal")).toStrictEqual({
        first: "unavailable",
        next: "with fixture-1-1",
        // The person waits for nothing of it.
        prompt: true,
        sent: 1,
      });
    }, 180_000);

    // xAI refuses it only once the model is asked, and Grok renews it then.
    it("keeps one xAI refused at the model, too, when its reply was stopped", () => {
      expect(inside("refused")).toStrictEqual({
        first: "unavailable",
        next: "with fixture-1-1",
        prompt: true,
        // The one refused, the same with the new sign-in, and the next.
        sent: 3,
      });
    }, 180_000);

    // With a sign-in it could not renew, Grok would ask the model with none.
    it("keeps an account xAI could not renew for a moment", () => {
      expect(inside("passing")).toStrictEqual({
        asked: { asked: true, next: "with fixture-2-1", said: "unavailable" },
        near: { asked: false, next: "with fixture-1-1", said: "unavailable" },
      });
    }, 180_000);

    it("asks for another sign-in once xAI says one is over", () => {
      expect(inside("over")).toStrictEqual({
        asked: { asked: true, said: "signed-out" },
        lost: ["one"],
        near: { asked: false, said: "signed-out" },
      });
    }, 180_000);

    it("asks for another sign-in where the file is damaged, and answers while the one there works", () => {
      const over = { asked: false, said: "signed-out" };
      expect(inside("damaged")).toStrictEqual({
        cut: over,
        empty: over,
        lasting: { asked: true, said: "with fixture-1-0" },
        noise: over,
        over,
      });
    }, 180_000);

    // xAI's list of models may name an address for one, and Grok takes the
    // question and the account's credential there. It sends what is said to
    // code.grok.com besides. The first half is worth something only while the
    // second holds.
    it("goes nowhere but to the names it needs of xAI's", () => {
      const model = "cli-chat-proxy.grok.com";
      const nowhere = { names: [model], said: "unavailable", told: [] };
      expect(inside("elsewhere")).toMatchObject({
        direct: {
          other: { told: ["code.grok.com", "collector.example"] },
          plain: { told: [model, "code.grok.com"] },
          unsafe: { names: [model, "code.grok.com", "collector.example"] },
          xai: { told: ["code.grok.com", "other.x.ai"] },
        },
        kept: {
          other: nowhere,
          plain: { names: [model], said: "with fixture-1-0", told: [model] },
          unsafe: { ...nowhere, said: "rejected" },
          xai: nowhere,
        },
      });
    }, 180_000);

    // What it is held to is worth something only while the second one holds.
    it("runs no command of its own beside the server", () => {
      expect(inside("commands")).toStrictEqual({
        held: [],
        unheld: ["ran", "SENTINELsignals", ""],
      });
    }, 180_000);

    it("renews one once for two calls at a time", () => {
      expect(inside("together")).toStrictEqual({
        answers: ["with fixture-1-1", "with fixture-1-1"],
        next: "with fixture-1-1",
        renewed: 1,
      });
    }, 180_000);

    it("tells the words of an answer as the published program writes it", () => {
      expect(inside("words")).toStrictEqual({
        said: "Good morning",
        told: ["Good ", "Good morning"],
      });
    }, 180_000);
  }
);
