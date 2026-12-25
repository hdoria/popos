// What port 443 of the calls takes for a name, and what its relay may reach
// (ops/turn.ts). The real thing is test/calls-turn-docker.test.ts.
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { BlockList, createServer as createPlain } from "node:net";
import type { Server } from "node:net";
import { createServer } from "node:tls";

import { describe, expect, it } from "vitest";

import {
  checkNames,
  checkTurnDomain,
  everyoneBut,
  lookUp,
  portTaken,
  tryTurn,
} from "../ops/turn";
import { makeCertificate } from "../src/main/self-signed";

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

const portOf = async (server: Server): Promise<number> => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const at = server.address();
  return typeof at === "object" && at !== null ? at.port : 0;
};

const DOMAIN = "turn.example.com";
const { cert, key } = makeCertificate(DOMAIN, [DOMAIN]);
// As LiveKit refuses whoever has no credential.
const refusal = (question: Buffer): Buffer => {
  const answer = Buffer.from(question.subarray(0, 20));
  answer.writeUInt16BE(0x01_13, 0);
  answer.writeUInt16BE(0, 2);
  return answer;
};

// What it says of a server with that certificate and those answers.
const says = async (
  answer: (question: Buffer) => Buffer | string,
  given: { ca?: string; domain?: string } = {}
): Promise<string> => {
  const server = createServer({ cert, key }, (socket) => {
    socket.on("error", () => {
      socket.destroy();
    });
    socket.once("data", (question: Buffer) => {
      socket.end(answer(question));
    });
  });
  try {
    const port = await portOf(server);
    await tryTurn({ ca: cert, domain: DOMAIN, port, ...given });
    return "it works";
  } catch (error) {
    return String(error);
  } finally {
    server.close();
  }
};

describe("whether port 443 works", () => {
  it("does with a certificate of its name and a relay that is refused", async () => {
    await expect(says(refusal)).resolves.toBe("it works");
  });

  it("doesn't with a certificate that no authority gave, or of another name", async () => {
    await expect(says(refusal, { ca: undefined })).resolves.toMatch(
      /self-signed/u
    );
    await expect(
      says(refusal, { domain: "other.example.com" })
    ).resolves.toMatch(/altnames/u);
  });

  it.each<[string, (question: Buffer) => Buffer | string]>([
    ["a web page", () => "HTTP/1.1 400 Bad Request\r\n\r\n"],
    ["too little", () => "x"],
    [
      "a relay given to anybody",
      (question) => {
        const answer = refusal(question);
        answer.writeUInt16BE(0x01_03, 0);
        return answer;
      },
    ],
    [
      "a refusal of something else",
      (question) => {
        const answer = refusal(question);
        answer.fill(0, 8);
        return answer;
      },
    ],
  ])("doesn't when it answers %s", async (_name, answer) => {
    await expect(says(answer)).resolves.toMatch(/didn't refuse a relay/u);
  });

  it("is seen taken by any program that listens there", async () => {
    const server = createPlain();
    const port = await portOf(server);
    await expect(portTaken(["::1", "127.0.0.1"], port)).resolves.toBeTruthy();
    server.close();
    await once(server, "close");
    await expect(portTaken(["::1", "127.0.0.1"], port)).resolves.toBeFalsy();
  });
});

// What is asked of a DNS that answers everything with that code.
const asked = async (code: number): Promise<unknown> => {
  const dns = createSocket("udp4");
  dns.on("message", (question, from) => {
    const answer = Buffer.from(question);
    answer.writeUInt16BE(0x81_80 + code, 2);
    dns.send(answer, from.port, from.address);
  });
  dns.bind(0, "127.0.0.1");
  await once(dns, "listening");
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  resolver.setServers([`127.0.0.1:${dns.address().port}`]);
  try {
    return await lookUp(DOMAIN, resolver).catch(String);
  } finally {
    dns.close();
  }
};

describe("the DNS of the name", () => {
  it("has no record when it says so, and not when it fails", async () => {
    await expect(asked(3)).resolves.toStrictEqual({ v4: [], v6: [] });
    await expect(asked(2)).resolves.toMatch(/DNS didn't answer/u);
    await expect(asked(5)).resolves.toMatch(/DNS didn't answer/u);
  });
});
