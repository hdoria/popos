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
      expect(names.said("site.test")).rejects.toThrow("Nobody said"),
    ]);
  }, 15_000);

  it("has no address when that is what was said", async () => {
    mute = createSocket("udp4");
    const said = mute;
    said.on("message", (question, { address, port }) => {
      const answer = Buffer.from(question);
      // An answer, and that there is no such name.
      answer.writeUInt16BE(0x81_83, 2);
      said.send(answer, port, address);
    });
    said.bind(0, "127.0.0.1");
    await once(said, "listening");
    const names = new Names([`127.0.0.1:${said.address().port}`]);
    await expect(names.said("site.test")).resolves.toStrictEqual([]);
    await expect(names.find("site.test")).rejects.toThrow("Nobody knows");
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
  const asSite = vi.fn<(host: string) => Promise<Address[]>>();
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
