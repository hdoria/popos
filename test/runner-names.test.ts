// The names the link looks up, and the addresses that what runs in a box is kept
// from (src/runner/names.ts, src/runner/kept.ts).
import { createSocket } from "node:dgram";
import type { Socket } from "node:dgram";
import { lookup as lookUp } from "node:dns/promises";
import { once } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Kept, rangesOf } from "../src/runner/kept.ts";
import { Names } from "../src/runner/names.ts";
import type { Address } from "../src/runner/names.ts";

const failure = (code: string): Error =>
  Object.assign(new Error(code), { code });

describe("a site's name", () => {
  let mute: Socket | undefined;

  afterEach(() => {
    mute?.close();
  });

  it("holds nothing else back while nobody answers for it", async () => {
    mute = createSocket("udp4");
    let heard = 0;
    mute.on("message", () => {
      heard += 1;
    });
    mute.bind(0, "127.0.0.1");
    await once(mute, "listening");
    const names = new Names([`127.0.0.1:${mute.address().port}`]);
    const all = Promise.allSettled(
      Array.from({ length: 30 }, async (_, n) => await names.find(`n${n}.test`))
    );
    await vi.waitFor(() => {
      expect(heard).toBeGreaterThan(30);
    });
    const from = Date.now();
    // What the link itself needs: one of the program's few threads.
    await lookUp("127.0.0.1");
    await lookUp("localhost");
    expect(Date.now() - from).toBeLessThan(1500);
    names.end();
    const ended = await all;
    expect(new Set(ended.map(({ status }) => status))).toStrictEqual(
      new Set(["rejected"])
    );
    expect(Date.now() - from).toBeLessThan(3000);
  }, 20_000);

  it("gives up by itself", async () => {
    mute = createSocket("udp4");
    mute.bind(0, "127.0.0.1");
    await once(mute, "listening");
    const names = new Names([`127.0.0.1:${mute.address().port}`]);
    await Promise.all([
      expect(names.find("site.test")).rejects.toThrow("Nobody knows"),
      expect(names.all("site.test")).rejects.toThrow("Nobody said"),
    ]);
  }, 15_000);

  // Answers each kind of question with a code of its own: 0 with an address, 2
  // that it failed (SERVFAIL), 3 that there is no such name, 5 that it won't say
  // (REFUSED).
  const says = async (v4: number, v6: number): Promise<Names> => {
    const said = createSocket("udp4");
    mute = said;
    said.on("message", (question, { address, port }) => {
      const kind = question.readUInt16BE(question.indexOf(0, 12) + 1);
      const code = kind === 28 ? v6 : v4;
      const answer = Buffer.from(
        question.subarray(0, question.indexOf(0, 12) + 5)
      );
      answer.writeUInt16BE(0x81_80 + code, 2);
      answer.writeUInt16BE(code === 0 ? 1 : 0, 6);
      answer.writeUInt32BE(0, 8);
      const bytes = kind === 28 ? [...Buffer.alloc(15), 1] : [93, 184, 216, 34];
      const record = Buffer.from([
        0xc0,
        12,
        0,
        kind,
        0,
        1,
        0,
        0,
        0,
        9,
        0,
        bytes.length,
        ...bytes,
      ]);
      said.send(
        code === 0 ? Buffer.concat([answer, record]) : answer,
        port,
        address
      );
    });
    said.bind(0, "127.0.0.1");
    await once(said, "listening");
    return new Names([`127.0.0.1:${said.address().port}`]);
  };

  it("has all its addresses, or none when that is what was said", async () => {
    const v4 = { address: "93.184.216.34", family: 4 };
    const both = await says(0, 0);
    await expect(both.all("site.test")).resolves.toStrictEqual([
      v4,
      { address: "::1", family: 6 },
    ]);
    mute?.close();
    const one = await says(0, 3);
    await expect(one.all("site.test")).resolves.toStrictEqual([v4]);
    mute?.close();
    const none = await says(3, 3);
    await expect(none.all("site.test")).resolves.toStrictEqual([]);
    await expect(none.find("site.test")).rejects.toThrow("Nobody knows");
  });

  it.each([
    ["one half fails", 0, 2],
    ["the other half fails", 2, 0],
    ["one half isn't told", 0, 5],
    ["one half fails and there is no other", 3, 2],
  ])("has no telling when %s", async (_what, v4, v6) => {
    const names = await says(v4, v6);
    await expect(names.all("site.test")).rejects.toThrow("Nobody said");
  });

  it.each([
    [2, 2],
    [5, 5],
    [2, 5],
  ])("may be one they can't tell of: %i and %i", async (v4, v6) => {
    const names = await says(v4, v6);
    await expect(names.all("site.test")).resolves.toBe("unable");
  });
});

describe("the addresses a box is kept from", () => {
  const NAMES: Record<string, string> = {
    "link.example": "93.184.216.34",
    "popos.example": "2606:4700::1111",
  };
  const lookup = vi.fn<(host: string) => Promise<Address[]>>(async (host) => {
    const address = NAMES[host];
    if (address === undefined) {
      return await Promise.reject(
        failure(host === "later.example" ? "EAI_AGAIN" : "ENOTFOUND")
      );
    }
    return [{ address, family: address.includes(":") ? 6 : 4 }];
  });
  // What the name servers say, which may be something else.
  const asSite = vi.fn<(host: string) => Promise<Address[] | "unable">>();
  const kept = (own = "link.example"): Kept =>
    new Kept({ asSite, lookup, own, ranges: [["203.0.114.0", 24]] });

  beforeEach(() => {
    lookup.mockClear();
    asSite.mockReset().mockResolvedValue([]);
  });

  it("are the server's, by both its names, and the ones that were named", async () => {
    const list = await kept().list("popos.example");
    expect(list.addresses.check("93.184.216.34")).toBeTruthy();
    expect(list.addresses.check("2606:4700::1111", "ipv6")).toBeTruthy();
    expect(list.addresses.check("203.0.114.9")).toBeTruthy();
    expect(list.addresses.check("93.184.216.35")).toBeFalsy();
  });

  it("are the server's as a site's name leads there too, and the names themselves", async () => {
    asSite.mockImplementation(async (host) => {
      const address = host === "popos.example" ? "93.184.216.40" : "8.8.4.4";
      return await Promise.resolve([{ address, family: 4 }]);
    });
    const list = await kept().list("popos.example");
    for (const one of ["93.184.216.34", "8.8.4.4", "93.184.216.40"]) {
      expect(list.addresses.check(one)).toBeTruthy();
    }
    expect([...list.names]).toStrictEqual(["link.example", "popos.example"]);
    // Also when only the name servers know it.
    asSite.mockResolvedValue([{ address: "93.184.216.41", family: 4 }]);
    const other = await kept().list("nobody.example");
    expect(other.addresses.check("93.184.216.41")).toBeTruthy();
    asSite.mockRejectedValue(new Error("Nobody said"));
    await expect(kept().list()).rejects.toThrow("Nobody said");
  });

  it("are the ones that were told before, while the name servers can't tell", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const one = kept();
      asSite.mockResolvedValueOnce([{ address: "8.8.4.4", family: 4 }]);
      await one.list();
      asSite.mockResolvedValue("unable");
      vi.advanceTimersByTime(29_000);
      await one.list();
      expect(asSite).toHaveBeenCalledOnce();
      // Half a minute is as long as an answer is believed.
      vi.advanceTimersByTime(2000);
      const { addresses } = await one.list();
      expect(asSite).toHaveBeenCalledTimes(2);
      expect(addresses.check("8.8.4.4")).toBeTruthy();
      expect(addresses.check("93.184.216.34")).toBeTruthy();
      // Nobody can say anything of this one.
      await expect(one.list("nobody.example")).rejects.toThrow(
        "Nobody can tell"
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("are asked of no name server when the server goes by its address", async () => {
    lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    const list = await kept("93.184.216.34").list();
    expect(list.addresses.check("93.184.216.34")).toBeTruthy();
    expect(asSite).not.toHaveBeenCalled();
  });

  it("are not told when the server's own can't be, but for a name nobody knows", async () => {
    await expect(kept("nobody.example").list()).rejects.toThrow("Nobody knows");
    await expect(kept().list("later.example")).rejects.toThrow("EAI_AGAIN");
    const list = await kept().list("nobody.example");
    expect(list.addresses.check("93.184.216.34")).toBeTruthy();
  });

  it("are looked up once for many, and again after a failure", async () => {
    const one = kept();
    await Promise.all(Array.from({ length: 9 }, async () => await one.list()));
    expect(lookup).toHaveBeenCalledOnce();
    await expect(one.list("later.example")).rejects.toThrow("EAI_AGAIN");
    await expect(one.list("later.example")).rejects.toThrow("EAI_AGAIN");
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("are read as whoever runs it writes them", () => {
    expect(rangesOf("")).toStrictEqual([]);
    expect(rangesOf(" 203.0.113.7, 2001:db8::/32\n10.0.0.0/8 ")).toStrictEqual([
      ["203.0.113.7", 32],
      ["2001:db8::", 32],
      ["10.0.0.0", 8],
    ]);
    for (const wrong of [
      "example.com",
      "1.2.3.4/33",
      "1.2.3.4/",
      "1.2.3.4/a",
      "1.2.3.4/8/8",
      "::1/129",
      "1.2.3",
    ]) {
      expect(rangesOf(wrong)).toBeUndefined();
    }
  });
});
