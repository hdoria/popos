// Who has an agent's browser, and what counts as a site: pure rules, on every
// machine. On PostgreSQL, with who may use one: postgres-browser-sessions.
import { describe, expect, it } from "vitest";

import {
  AGENT_MS,
  begin,
  freed,
  going,
  handBack,
  holdNow,
  keptUntil,
  PERSON_MS,
  take,
} from "../src/core/browser-control";
import type { Control, ControlRefusal } from "../src/core/browser-control";
import { siteOf } from "../src/shared/browser-sessions";

const NOW = 1_000_000;
const FREE: Control = { turn: 4 };

const given = (answer: Control | ControlRefusal): Control => {
  if (typeof answer === "string") {
    throw new TypeError(`Refused: ${answer}`);
  }
  return answer;
};

describe("who has an agent's browser", () => {
  it("goes from hand to hand, each time in a new turn", () => {
    const agent = given(begin(FREE, "ana", NOW));
    expect(agent).toStrictEqual({
      hold: { by: "agent", personId: "ana", until: NOW + AGENT_MS },
      turn: 5,
    });
    const person = given(take(agent, "ana", NOW));
    expect(person).toStrictEqual({
      hold: { by: "person", personId: "ana", until: NOW + PERSON_MS },
      turn: 6,
    });
    const back = given(handBack(person, { personId: "ana", turn: 6 }, NOW));
    expect(back).toMatchObject({ hold: { by: "agent" }, turn: 7 });
    expect(freed(back)).toStrictEqual({ turn: 8 });
  });

  it("is one person's at a time, until their time ends", () => {
    const agent = given(begin(FREE, "ana", NOW));
    expect(begin(agent, "bia", NOW)).toBe("busy");
    expect(take(agent, "bia", NOW)).toBe("busy");
    const late = NOW + AGENT_MS;
    expect(holdNow(agent, late)).toBeUndefined();
    // Two turns after: only what goes from hand to hand comes right after.
    for (const change of [take, begin]) {
      expect(given(change(agent, "bia", late))).toMatchObject({
        hold: { personId: "bia" },
        turn: 7,
      });
    }
  });

  it("isn't had by the time of a clock that was ahead", () => {
    const ahead = NOW + 60 * 60_000;
    for (const [hold, lasts] of [
      [given(begin(FREE, "ana", ahead)), AGENT_MS],
      [given(take(FREE, "ana", ahead)), PERSON_MS],
    ] as const) {
      expect(holdNow(hold, NOW)).toBeUndefined();
      expect(given(take(hold, "bia", NOW))).toMatchObject({
        hold: { personId: "bia", until: NOW + PERSON_MS },
        turn: 7,
      });
      // Asked a moment before, it is still had.
      expect(holdNow(hold, ahead - 1000)?.until).toBe(ahead + lasts);
    }
  });

  it("isn't the agent's while the person has it", () => {
    const person = given(take(FREE, "ana", NOW));
    expect(begin(person, "ana", NOW)).toBe("person");
    expect(begin(person, "bia", NOW)).toBe("busy");
  });

  it("taken twice by the same person, is the same turn for longer", () => {
    const person = given(take(FREE, "ana", NOW));
    const again = given(take(person, "ana", NOW + 1000));
    expect(again.turn).toBe(person.turn);
    expect(again.hold?.until).toBe(NOW + 1000 + PERSON_MS);
  });

  it("is of the answer that began last", () => {
    const first = given(begin(FREE, "ana", NOW));
    const second = given(begin(first, "ana", NOW));
    const asks = (turn: number) =>
      going(second, { by: "agent", personId: "ana", turn }, NOW);
    expect([asks(first.turn), asks(second.turn)]).toStrictEqual([false, true]);
  });

  it("is nobody's when handed back while the agents are paused", () => {
    const person = given(take(FREE, "ana", NOW));
    const asked = { paused: true, personId: "ana", turn: person.turn };
    // Not the turn right after: whoever takes it next may be someone else.
    expect(handBack(person, asked, NOW)).toStrictEqual({
      turn: person.turn + 2,
    });
    expect(handBack(person, { ...asked, personId: "bia" }, NOW)).toBe("turn");
  });

  it("refuses to be handed back by anyone but whoever has it, in that turn", () => {
    const person = given(take(FREE, "ana", NOW));
    const { turn } = person;
    const late = NOW + PERSON_MS;
    expect(handBack(person, { personId: "bia", turn }, NOW)).toBe("turn");
    expect(handBack(person, { personId: "ana", turn: 4 }, NOW)).toBe("turn");
    expect(handBack(person, { personId: "ana", turn }, late)).toBe("turn");
    const agent = given(begin(FREE, "ana", NOW));
    expect(handBack(agent, { personId: "ana", turn: 5 }, NOW)).toBe("turn");
  });

  it("lasts its whole time from the last use, written now and then", () => {
    const hold = {
      by: "person",
      personId: "ana",
      until: NOW + PERSON_MS,
    } as const;
    expect(keptUntil(hold, NOW + 1000)).toBeUndefined();
    const later = NOW + 6000;
    expect(keptUntil(hold, later)).toBe(later + PERSON_MS);
  });
});

describe("a site an agent may visit", () => {
  it.each([
    ["example.com", "example.com"],
    ["  Loja.Example.COM ", "loja.example.com"],
    ["https://www.example.com/entrar?de=a#b", "www.example.com"],
    ["ação.example.com", "xn--ao-siap.example.com"],
    ["example.com.", "example.com"],
  ])("reads %s", (typed, site) => {
    expect(siteOf(typed)).toBe(site);
  });

  it.each([
    "",
    "com",
    "localhost",
    "10.0.0.1",
    "0x7f.1",
    "2130706433",
    "[::1]",
    "*.example.com",
    "example.com:8443",
    "ana@example.com",
    "exa mple.com",
    String.raw`example.com\@evil.example`,
    "example%2ecom",
    "ftp://example.com",
    "-a.example.com",
    "com.br",
    "co.uk",
    `${"a".repeat(64)}.com`,
  ])("refuses %j", (typed) => {
    expect(siteOf(typed)).toBeUndefined();
  });
});
