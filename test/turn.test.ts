// What port 443 of the calls takes for a name, and what its relay may reach
// (ops/turn.ts). The real thing is test/calls-turn-docker.test.ts.
import { BlockList } from "node:net";

import { describe, expect, it } from "vitest";

import { checkNames, checkTurnDomain, everyoneBut } from "../ops/turn";

const PUBLIC = "203.0.113.7";

describe("the relay of the calls", () => {
  it.each([PUBLIC, "0.0.0.0", "255.255.255.255", "128.0.0.0", "10.0.0.1"])(
    "is kept from every address but %s",
    (own) => {
      const kept = new BlockList();
      const blocks = everyoneBut(own).map((block) => block.split("/"));
      for (const [net = "", bits] of blocks) {
        kept.addSubnet(net, Number(bits));
      }
      expect(kept.check(own)).toBeFalsy();
      // Together they are everything but one address, with none counted twice.
      const size = blocks.reduce(
        (all, [, bits]) => all + 2 ** (32 - Number(bits)),
        0
      );
      expect(size).toBe(2 ** 32 - 1);
      expect(blocks).toHaveLength(32);
    }
  );
});

describe("the name of port 443", () => {
  it.each([
    "turn",
    "Turn.example.com",
    "https://turn.example.com",
    "a..b",
    "turn.example.com:443",
    "`x`.example.com",
    "203.0.113.7",
    "-a.example.com",
    "",
  ])("is a host name, not %j", (name) => {
    expect(() => checkTurnDomain(name)).toThrow(/--turn-domain/u);
  });

  it.each([
    [[], []],
    [["198.51.100.1"], []],
    [[PUBLIC, "198.51.100.1"], []],
    [[PUBLIC], ["2001:db8::1"]],
  ])("leads to this host alone, not to %j and %j", (v4, v6) => {
    expect(() => {
      checkNames("turn.example.com", PUBLIC, { v4, v6 });
    }).toThrow(`A turn.example.com ${PUBLIC}`);
  });

  it("is taken when it does", () => {
    expect(() => {
      checkNames(checkTurnDomain("turn.example.com"), PUBLIC, {
        v4: [PUBLIC],
        v6: [],
      });
    }).not.toThrow();
  });
});
