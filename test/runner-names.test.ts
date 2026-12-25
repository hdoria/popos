// The names the link looks up, and the addresses that what runs in a box is kept
// from (src/runner/names.ts, src/runner/kept.ts).
import { createSocket } from "node:dgram";
import type { Socket } from "node:dgram";
import { lookup as lookUp } from "node:dns/promises";
import { once } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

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
    await expect(names.find("site.test")).rejects.toThrow("Nobody knows");
  }, 15_000);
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
  const kept = (own = "link.example"): Kept =>
    new Kept({ lookup, own, ranges: [["203.0.114.0", 24]] });

  it("are the server's, by both its names, and the ones that were named", async () => {
    const list = await kept().list("popos.example");
    expect(list.check("93.184.216.34")).toBeTruthy();
    expect(list.check("2606:4700::1111", "ipv6")).toBeTruthy();
    expect(list.check("203.0.114.9")).toBeTruthy();
    expect(list.check("93.184.216.35")).toBeFalsy();
  });

  it("are not told when the server's own can't be, but for a name nobody knows", async () => {
    await expect(kept("nobody.example").list()).rejects.toThrow("ENOTFOUND");
    await expect(kept().list("later.example")).rejects.toThrow("EAI_AGAIN");
    const list = await kept().list("nobody.example");
    expect(list.check("93.184.216.34")).toBeTruthy();
  });

  it("are looked up once for many, and again after a failure", async () => {
    lookup.mockClear();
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
