// The server says how long until the first thing of an inbox is over, and when each one is. The apps take its clock from
// the two, so they have to count the same things to the same moment (src/shared/inbox-expiry.ts).
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { expireInbox, NOTICE_MS } from "../src/shared/inbox-expiry";
import type { Inbox } from "../src/shared/types";
import { phoneApp } from "./helpers/phone-app";
import type { PhoneApp } from "./helpers/phone-app";

const NOW = 5_000_000_000_000;
const HOUR = 3_600_000;

const question = (left: number): Inbox["questions"][number] => ({
  agentId: "a",
  askedTo: "p",
  conversationId: "c",
  createdAt: 1,
  deadlineAt: NOW + left,
  id: `q${left}`,
  requestedBy: "p",
  state: "open",
  text: "Which one?",
});
const joined = (left: number): NonNullable<Inbox["joined"]>[number] => ({
  at: NOW + left - NOTICE_MS - 1,
  personId: "p",
});

describe("the server's clock, in an inbox on the phone", () => {
  let phone: PhoneApp;
  beforeAll(async () => {
    phone = await phoneApp();
  });

  it.each([
    ["a question", { questions: [question(HOUR), question(2 * HOUR)] }],
    [
      "someone who joined",
      { joined: [joined(HOUR)], questions: [question(2 * HOUR)] },
    ],
  ])("comes from %s, when that is over first", (_first, some) => {
    const sent = expireInbox({ approvals: [], ...some }, NOW);
    expect(sent.refreshInMs).toBe(HOUR);
    expect(phone.Inbox.decode(structuredClone(sent)).serverNow).toBe(NOW);
  });

  it("counts a notice as long on the iPhone too", () => {
    const models = readFileSync(
      path.join(
        import.meta.dirname,
        "../mobile/ios/Core/Sources/TucanoCore/Models.swift"
      ),
      "utf-8"
    );
    const days = /joinedNotice = (?<days>\d+) \* 86_400_000\.0 \+ 1$/mu.exec(
      models
    )?.groups?.days;
    expect(Number(days) * 86_400_000).toBe(NOTICE_MS);
  });
});
