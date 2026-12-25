// What leaves for a push service (docs/postgres-push.md): the message only the
// browser can read, the note that says which server sent it, what each answer
// means, and the line they wait in. No service is reached.
import { createPublicKey, randomBytes, verify } from "node:crypto";

import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PostgresPush } from "../src/core/postgres/push";
import { PostgresPushDevices } from "../src/core/postgres/push-devices";
import type { PushTarget } from "../src/core/postgres/push-devices";
import { areKeys, encrypted } from "../src/core/web-push/encrypt";
import { PushQueue } from "../src/core/web-push/queue";
import type { Attempt } from "../src/core/web-push/queue";
import {
  isPushService,
  pushSender,
  pushService,
} from "../src/core/web-push/send";
import type { Sent } from "../src/core/web-push/send";
import { PushIdentity } from "../src/core/web-push/vapid";
import type { PushWhy } from "../src/shared/push";
import { pushBrowser } from "./helpers/push-browser";

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/a-device";
const bytes = (text: string): Buffer => Buffer.from(text, "base64url");
const text = (value: Buffer): string => value.toString("base64url");

const answers = (answer: () => Response) =>
  vi.fn<typeof fetch>(async () => {
    await Promise.resolve();
    return answer();
  });

const says = (answer: Sent) =>
  vi.fn<() => Promise<Sent | undefined>>(async () => {
    await Promise.resolve();
    return answer;
  });

const settle = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

const identity = (installation = "one"): PushIdentity =>
  new PushIdentity(Buffer.alloc(32, 7), installation, "https://a.example");

describe("the message", () => {
  it("is the one RFC 8291 gives as its example", () => {
    const plain = "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24";
    const message = encrypted(
      bytes(plain).toString("utf-8"),
      {
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
        p256dh:
          "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      },
      {
        pad: false,
        privateKey: bytes("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
        salt: bytes("DGv6ra1nlYgDCS1FRnbzlw"),
      }
    );
    expect(text(message)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
    );
  });

  it("is read by its browser alone, and its length says nothing", () => {
    const [one, other] = [pushBrowser(), pushBrowser()];
    const short = encrypted("oi", one.keys);
    const long = encrypted("olá".repeat(150), one.keys);
    expect(one.read(short)).toBe("oi");
    expect(one.read(long)).toBe("olá".repeat(150));
    expect(long).toHaveLength(short.length);
    expect(() => other.read(short)).toThrow("authenticate");
    expect(encrypted("oi", one.keys)).not.toStrictEqual(short);
  });

  it("refuses more than a push service takes", () => {
    const { keys } = pushBrowser();
    expect(encrypted("a".repeat(3900), keys).length).toBeLessThanOrEqual(4096);
    expect(() => encrypted("a".repeat(4096), keys)).toThrow("this long");
  });

  it("takes only keys a browser gives", () => {
    const { auth, p256dh } = pushBrowser().keys;
    expect(areKeys({ auth, p256dh })).toBeTruthy();
    for (const wrong of [
      { auth: "", p256dh },
      { auth: text(randomBytes(15)), p256dh },
      { auth: `${auth}!`, p256dh },
      { auth, p256dh: "" },
      { auth, p256dh: text(bytes(p256dh).subarray(1)) },
      { auth, p256dh: text(Buffer.alloc(65, 4)) },
    ]) {
      expect(areKeys(wrong)).toBeFalsy();
    }
  });
});

describe("who this server says it is", () => {
  it("is the same after a restart, and another on another installation", () => {
    expect(identity().publicKey).toBe(identity().publicKey);
    expect(identity("two").publicKey).not.toBe(identity().publicKey);
    expect(bytes(identity().publicKey)).toHaveLength(65);
    expect(() => new PushIdentity(Buffer.alloc(16), "one", "")).toThrow(
      "32 bytes"
    );
  });

  it("signs a note for that service alone, good for half a day", () => {
    const me = identity();
    const now = Date.UTC(2026, 11, 24, 12);
    const parts =
      /^vapid t=(?<head>[^.]+)\.(?<claims>[^.]+)\.(?<seal>[^,]+), ?k=(?<key>.+)$/u.exec(
        me.authorization(ENDPOINT, now)
      )?.groups;
    const { claims = "", head = "", key = "", seal = "" } = parts ?? {};
    expect(key).toBe(me.publicKey);
    const point = bytes(me.publicKey);
    const publicKey = createPublicKey({
      format: "jwk",
      key: {
        crv: "P-256",
        kty: "EC",
        x: text(point.subarray(1, 33)),
        y: text(point.subarray(33)),
      },
    });
    const signed = Buffer.from(`${head}.${claims}`);
    const how = { dsaEncoding: "ieee-p1363", key: publicKey } as const;
    expect(verify("sha256", signed, how, bytes(seal))).toBeTruthy();
    expect(JSON.parse(bytes(head).toString("utf-8"))).toStrictEqual({
      alg: "ES256",
      typ: "JWT",
    });
    expect(JSON.parse(bytes(claims).toString("utf-8"))).toStrictEqual({
      aud: "https://fcm.googleapis.com",
      exp: now / 1000 + 12 * 60 * 60,
      sub: "https://a.example",
    });
  });

  // Apple's service refuses `localhost`, and takes a note without an address.
  it("gives no address when only this machine answers there", () => {
    const me = new PushIdentity(Buffer.alloc(32, 7), "one", undefined);
    const note = me.authorization("https://web.push.apple.com/Qx", 0);
    const [, claims = ""] = note.split(".");
    expect(JSON.parse(bytes(claims).toString("utf-8"))).toStrictEqual({
      aud: "https://web.push.apple.com",
      exp: 12 * 60 * 60,
    });
  });

  it("names a topic that gives nothing away", () => {
    const topic = identity().topic(ENDPOINT, "mention:c-1");
    expect(topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/u);
    expect(topic).toBe(identity().topic(ENDPOINT, "mention:c-1"));
    expect(topic).not.toBe(identity().topic(`${ENDPOINT}2`, "mention:c-1"));
    expect(topic).not.toBe(identity().topic(ENDPOINT, "mention:c-2"));
  });
});

describe("the address", () => {
  it.each([
    [ENDPOINT, "google"],
    ["https://updates.push.services.mozilla.com/wpush/v2/x", "mozilla"],
    ["https://wns2-by3p.notify.windows.com/w/?token=x", "microsoft"],
    ["https://wns2-pn1p.notify.windows.com/w/?token=x", "microsoft"],
    ["https://web.push.apple.com/Qx", "apple"],
    ["https://127.0.0.1/x", undefined],
  ])("is of one service, whichever its machine: %s", (endpoint, service) => {
    expect(pushService(endpoint)).toBe(service);
  });

  it.each([
    ENDPOINT,
    "https://updates.push.services.mozilla.com/wpush/v2/x",
    "https://wns2-by3p.notify.windows.com/w/?token=x",
    "https://web.push.apple.com/Qx",
  ])("takes the service of a browser: %s", (endpoint) => {
    expect(isPushService(endpoint)).toBeTruthy();
  });

  it.each([
    "",
    "not one",
    "http://fcm.googleapis.com/x",
    "https://fcm.googleapis.com:8443/x",
    "https://someone@fcm.googleapis.com/x",
    "https://fcm.googleapis.com/x#y",
    "https://fcm.googleapis.com.example/x",
    "https://127.0.0.1/x",
    "https://169.254.169.254/latest",
    "https://a.b.push.apple.com/x",
    "https://example/fcm.googleapis.com",
  ])("takes no other: %s", (endpoint) => {
    expect(isPushService(endpoint)).toBeFalsy();
  });
});

describe("the sending", () => {
  const { keys, read } = pushBrowser();
  const to = { ...keys, endpoint: ENDPOINT };
  const message = { tag: "t", text: "oi", urgent: true };
  const never = new AbortController().signal;

  const sent = async (request: typeof fetch): Promise<Sent> =>
    await pushSender(identity(), request)(to, message, never);
  const after = async (asked: string): Promise<Sent> =>
    await sent(
      answers(
        () =>
          new Response(null, {
            headers: { "retry-after": asked },
            status: 429,
          })
      )
    );

  it("sends the message closed, follows no redirect and waits so long", async () => {
    const request = answers(() => new Response(null, { status: 201 }));
    await expect(sent(request)).resolves.toStrictEqual({ status: "sent" });
    const [url, init] = request.mock.calls[0] ?? [];
    expect(url).toBe(ENDPOINT);
    expect(init?.redirect).toBe("error");
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init?.headers);
    expect(headers.get("content-encoding")).toBe("aes128gcm");
    expect(headers.get("ttl")).toBe("86400");
    expect(headers.get("urgency")).toBe("high");
    expect(headers.get("topic")).toBe(identity().topic(ENDPOINT, "t"));
    const body = await new Response(init?.body).arrayBuffer();
    expect(read(Buffer.from(body))).toBe("oi");
  });

  it.each([
    [404, { status: "gone" }],
    [410, { status: "gone" }],
    [400, { code: 400, status: "refused" }],
    [403, { code: 403, status: "refused" }],
    [413, { code: 413, status: "refused" }],
    [429, { code: 429, status: "later" }],
    [503, { code: 503, status: "later" }],
  ])("knows what a %i means", async (status, means) => {
    await expect(
      sent(answers(() => new Response("why", { status })))
    ).resolves.toStrictEqual(means);
  });

  it("waits what it was asked to, within reason", async () => {
    await expect(after("7")).resolves.toMatchObject({ after: 7000 });
    await expect(after("999999")).resolves.toMatchObject({ after: 300_000 });
    await expect(after("Mon, 01 Jan 2001 00:00:00 GMT")).resolves.toMatchObject(
      { after: 0 }
    );
    await expect(after("soon")).resolves.toStrictEqual({
      code: 429,
      status: "later",
    });
  });

  describe("when it is asked to wait until a date", () => {
    const MINUTE_MS = 60_000;
    const DATE = "Thu, 24 Dec 2026 12:00:00 GMT";
    const IN_TWO = "Thu, 24 Dec 2026 12:02:00 GMT";
    // How far off this server's clock is.
    const clocks = [
      ["right", 0],
      ["3 minutes ahead", 3 * MINUTE_MS],
      ["3 minutes behind", -3 * MINUTE_MS],
    ] as const;
    const waits = async (
      headers: Record<string, string>,
      off = 0
    ): Promise<Sent> => {
      vi.setSystemTime(Date.parse(DATE) + off);
      return await sent(
        answers(() => new Response(null, { headers, status: 503 }))
      );
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each(clocks)(
      "counts from the date of the answer, with its own clock %s",
      async (_, off) => {
        await expect(
          waits({ date: DATE, "retry-after": IN_TWO }, off)
        ).resolves.toMatchObject({ after: 2 * MINUTE_MS });
      }
    );

    it.each([
      ["right", 0, 2 * MINUTE_MS],
      ["a minute behind", -MINUTE_MS, 3 * MINUTE_MS],
      ["3 minutes ahead", 3 * MINUTE_MS, 0],
      ["4 minutes behind", -4 * MINUTE_MS, 5 * MINUTE_MS],
    ])(
      "counts from its own clock, %s, when the answer has no date that reads",
      async (_, off, wait) => {
        await expect(
          waits({ "retry-after": IN_TWO }, off)
        ).resolves.toMatchObject({ after: wait });
        await expect(
          waits({ date: "soon", "retry-after": IN_TWO }, off)
        ).resolves.toMatchObject({ after: wait });
      }
    );

    it.each([
      ["years ahead", "Fri, 24 Dec 2066 12:00:00 GMT", 0],
      ["years behind", "Thu, 01 Jan 1970 00:00:00 GMT", 5 * MINUTE_MS],
    ])("stays within reason when that date is %s", async (_, date, wait) => {
      await expect(
        waits({ date, "retry-after": IN_TWO })
      ).resolves.toMatchObject({ after: wait });
    });

    it.each(clocks)(
      "takes seconds as they come, with its own clock %s",
      async (_, off) => {
        await expect(
          waits({ date: DATE, "retry-after": "7" }, off)
        ).resolves.toMatchObject({ after: 7000 });
      }
    );
  });

  it("tries later when there is no answer", async () => {
    const request = answers(() => {
      throw new TypeError("fetch failed");
    });
    await expect(sent(request)).resolves.toStrictEqual({ status: "later" });
  });

  it("writes to no address that isn't a push service", async () => {
    const request = vi.fn<typeof fetch>();
    const send = pushSender(identity(), request);
    await expect(
      send({ ...to, endpoint: "https://127.0.0.1/x" }, message, never)
    ).resolves.toStrictEqual({ status: "gone" });
    expect(request).not.toHaveBeenCalled();
  });
});

const DAY_MS = 24 * 60 * 60_000;
const SENT: Sent = { status: "sent" };
const busy = (after: number) => says({ after, code: 429, status: "later" });
const place = (key: string) => ({ key, service: "one" });
// A hundred to one service.
const fill = (line: PushQueue, name: string, attempt: Attempt): void => {
  for (let i = 0; i < 100; i += 1) {
    line.add({ key: `${name} ${i}`, service: name }, attempt);
  }
};
// Goes under that key and no other.
const moves = (key: string) =>
  vi.fn<Attempt>(async (_, under) => {
    await Promise.resolve();
    return under === key ? SENT : { key, status: "moved" };
  });
// Ends only when the line stops.
const endless: Attempt = async (signal) =>
  await new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      resolve(SENT);
    });
  });

describe("the waiting line", () => {
  beforeEach(() => {
    // Far from the time elapsed, so that neither passes for the other.
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 24) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("tries three times, 5 and 30 seconds apart, then lets go", async () => {
    const gaveUp = vi.fn<(code: number | undefined) => void>();
    const line = new PushQueue({ gaveUp });
    const attempt = says({ code: 503, status: "later" });
    line.add(place("a"), attempt);
    await settle();
    expect(attempt).toHaveBeenCalledOnce();
    await settle(4999);
    expect(attempt).toHaveBeenCalledOnce();
    await settle(1);
    expect(attempt).toHaveBeenCalledTimes(2);
    await settle(30_000);
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(gaveUp).toHaveBeenCalledExactlyOnceWith(503);
    await settle(600_000);
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["back", -30 * DAY_MS],
    ["forward", 30 * DAY_MS],
  ])("waits as long when the server's clock is set %s", async (_, by) => {
    const line = new PushQueue();
    const [old, newer] = [busy(60_000), says(SENT)];
    line.add(place("a"), old);
    await settle();
    vi.setSystemTime(Date.now() + by);
    line.add(place("a"), newer);
    await settle(59_999);
    expect(newer).not.toHaveBeenCalled();
    await settle(1);
    expect(newer).toHaveBeenCalledOnce();
  });

  it("does not insist on a refusal, and a crash is tried again", async () => {
    const gaveUp = vi.fn<(code: number | undefined) => void>();
    const line = new PushQueue({ gaveUp });
    const refused = says({ code: 403, status: "refused" });
    const crashed = vi
      .fn<() => Promise<Sent | undefined>>()
      .mockRejectedValueOnce(new Error("database"))
      .mockResolvedValue({ status: "sent" });
    line.add(place("a"), refused);
    line.add(place("b"), crashed);
    await settle(600_000);
    expect(refused).toHaveBeenCalledOnce();
    expect(crashed).toHaveBeenCalledTimes(2);
    expect(gaveUp).toHaveBeenCalledExactlyOnceWith(403);
  });

  it("keeps only the latest of those with the same key", async () => {
    const line = new PushQueue();
    const old = says({ status: "later" });
    const newer = says({ status: "sent" });
    line.add(place("a"), old);
    await settle();
    line.add(place("a"), newer);
    await settle(600_000);
    expect(old).toHaveBeenCalledOnce();
    expect(newer).toHaveBeenCalledOnce();
  });

  it("lets go of one that failed while a newer one came", async () => {
    const line = new PushQueue();
    const ends: (() => void)[] = [];
    const old = vi.fn<() => Promise<Sent>>(
      async () =>
        await new Promise<Sent>((resolve) => {
          ends.push(() => {
            resolve({ status: "later" });
          });
        })
    );
    const newer = says({ status: "sent" });
    line.add(place("a"), old);
    await settle();
    line.add(place("a"), newer);
    ends[0]?.();
    await settle(600_000);
    expect(old).toHaveBeenCalledOnce();
    expect(newer).toHaveBeenCalledOnce();
  });

  it("sends eight at a time, and one at a time for the same key", async () => {
    const line = new PushQueue();
    const ends: (() => void)[] = [];
    const slow = vi.fn<() => Promise<Sent>>(
      async () =>
        await new Promise<Sent>((resolve) => {
          ends.push(() => {
            resolve({ status: "sent" });
          });
        })
    );
    for (let i = 0; i < 10; i += 1) {
      line.add({ key: `${i}`, service: `${i}` }, slow);
    }
    line.add(place("0"), slow);
    await settle();
    expect(slow).toHaveBeenCalledTimes(8);
    ends[1]?.();
    await settle();
    expect(slow).toHaveBeenCalledTimes(9);
    ends[0]?.();
    ends[2]?.();
    await settle();
    expect(slow).toHaveBeenCalledTimes(11);
  });

  it("keeps the others moving while one service doesn't answer", async () => {
    const line = new PushQueue();
    const stuck = vi.fn<() => Promise<Sent>>(
      async () =>
        await new Promise<Sent>((resolve) => {
          setTimeout(() => {
            resolve({ status: "later" });
          }, 10_000);
        })
    );
    for (let i = 0; i < 40; i += 1) {
      line.add({ key: `stuck ${i}`, service: "down" }, stuck);
    }
    const good = says({ status: "sent" });
    for (let i = 0; i < 20; i += 1) {
      line.add({ key: `good ${i}`, service: "up" }, good);
    }
    await settle();
    expect(good).toHaveBeenCalledTimes(20);
    expect(stuck).toHaveBeenCalledTimes(3);
    // Its own still go, three at a time.
    await settle(10_000);
    expect(stuck).toHaveBeenCalledTimes(6);
  });

  it("gives back the place of one with nobody left to tell", async () => {
    const line = new PushQueue();
    const nobody = vi.fn<Attempt>(async (): Promise<undefined> => {
      await Promise.resolve();
      return undefined;
    });
    fill(line, "one", nobody);
    const last = says(SENT);
    line.add(place("last"), last);
    await settle();
    expect(nobody).toHaveBeenCalledTimes(100);
    expect(last).toHaveBeenCalledOnce();
  });

  it("sends the first in line, whatever its service", async () => {
    const line = new PushQueue();
    const ends: (() => void)[] = [];
    // All eight places taken, each by a service of its own.
    for (let i = 0; i < 8; i += 1) {
      line.add(
        { key: `taken ${i}`, service: `${i}` },
        async () =>
          await new Promise((resolve) => {
            ends.push(() => {
              resolve(SENT);
            });
          })
      );
    }
    const left: string[] = [];
    const came = ["a 1", "b 1", "b 2", "a 2", "c 1", "a 3"];
    for (const key of came) {
      line.add({ key, service: key.slice(0, 1) }, async () => {
        left.push(key);
        return await Promise.resolve(SENT);
      });
    }
    await settle();
    expect(left).toStrictEqual([]);
    ends[0]?.();
    await settle();
    expect(left).toStrictEqual(came);
  });

  describe("how many go to one service", () => {
    // Answers after so long, and counts how many wait for it at once.
    const service = (after: () => number, answer: Sent = SENT) => {
      const seen = { most: 0, now: 0, times: 0 };
      const attempt = async (): Promise<Sent> => {
        seen.now += 1;
        seen.times += 1;
        seen.most = Math.max(seen.most, seen.now);
        await new Promise((resolve) => {
          setTimeout(resolve, after());
        });
        seen.now -= 1;
        return answer;
      };
      return { attempt, seen };
    };

    it("is more once it answers soon, and still leaves room", async () => {
      const line = new PushQueue();
      const { attempt, seen } = service(() => 100);
      fill(line, "up", attempt);
      await settle();
      // Nothing is known of it yet.
      expect(seen.now).toBe(3);
      await settle(500);
      expect(seen.now).toBe(6);
      const other = says(SENT);
      line.add({ key: "a", service: "other" }, other);
      await settle();
      expect(other).toHaveBeenCalledOnce();
      await settle(10_000);
      expect(seen).toStrictEqual({ most: 6, now: 0, times: 100 });
    });

    it.each<[string, number, Sent]>([
      ["answers late", 3000, SENT],
      ["fails", 100, { code: 503, status: "later" }],
    ])("is three while it %s", async (_, after, answer) => {
      const line = new PushQueue();
      const { attempt, seen } = service(() => after, answer);
      fill(line, "down", attempt);
      await settle(4500);
      expect(seen.times).toBeGreaterThan(3);
      expect(seen.most).toBe(3);
    });

    it("is three again once it stops answering, and nobody waits for it", async () => {
      const line = new PushQueue();
      let after = 100;
      const { attempt, seen } = service(() => after);
      fill(line, "up", attempt);
      await settle(500);
      expect(seen.now).toBe(6);
      after = 10_000;
      await settle(100);
      const other = says(SENT);
      fill(line, "other", other);
      await settle();
      expect(seen.now).toBe(6);
      expect(other).toHaveBeenCalledTimes(100);
      await settle(10_000);
      expect(seen.now).toBe(3);
    });
  });

  describe("when one has to go under another key", () => {
    it("waits what was asked of that key, in the place of an older one", async () => {
      const line = new PushQueue();
      const [older, one] = [busy(60_000), moves("a")];
      line.add(place("a"), older);
      line.add(place("b"), one);
      await settle(59_999);
      expect(one).toHaveBeenCalledOnce();
      await settle(1);
      expect(one).toHaveBeenCalledTimes(2);
      expect(older).toHaveBeenCalledOnce();
    });

    it("gives way to a newer one, waiting or on its way", async () => {
      const line = new PushQueue();
      const [first, waiting] = [moves("a"), busy(60_000)];
      first.mockResolvedValueOnce({ status: "later" });
      line.add(place("b"), first);
      line.add(place("a"), waiting);
      await settle(600_000);
      expect(first).toHaveBeenCalledTimes(2);
      expect(waiting).toHaveBeenCalledTimes(3);

      const second = moves("d");
      let end: (() => void) | undefined;
      const leaving = vi.fn<Attempt>(
        async () =>
          await new Promise((resolve) => {
            end = () => {
              resolve(SENT);
            };
          })
      );
      line.add(place("c"), second);
      line.add(place("d"), leaving);
      await settle();
      end?.();
      await settle(600_000);
      expect(second).toHaveBeenCalledOnce();
      expect(leaving).toHaveBeenCalledOnce();
    });

    it("goes after an older one on its way", async () => {
      const line = new PushQueue();
      let end: (() => void) | undefined;
      const older = vi.fn<Attempt>(
        async () =>
          await new Promise((resolve) => {
            end = () => {
              resolve({ after: 60_000, code: 429, status: "later" });
            };
          })
      );
      const one = moves("a");
      line.add(place("a"), older);
      line.add(place("b"), one);
      await settle(1000);
      expect(one).toHaveBeenCalledOnce();
      end?.();
      await settle(59_999);
      expect(one).toHaveBeenCalledOnce();
      await settle(1);
      expect(one).toHaveBeenCalledTimes(2);
      expect(older).toHaveBeenCalledOnce();
    });

    it("still goes where a newer one was given up", async () => {
      const line = new PushQueue();
      let under = "b";
      const one = vi.fn<Attempt>(async (_, key) => {
        await Promise.resolve();
        if (key !== under) {
          return { key: under, status: "moved" };
        }
        return key === "b"
          ? { after: 250_000, code: 429, status: "later" }
          : SENT;
      });
      line.add(place("b"), one);
      const newer = busy(100_000);
      line.add(place("a"), newer);
      await settle(200_000);
      expect(newer).toHaveBeenCalledTimes(3);
      under = "a";
      await settle(99_999);
      expect(one).toHaveBeenCalledTimes(2);
      await settle(1);
      expect(one).toHaveBeenCalledTimes(3);
    });

    it("has three tries in all", async () => {
      const gaveUp = vi.fn<(code: number | undefined) => void>();
      const line = new PushQueue({ gaveUp });
      const tried: string[] = [];
      line.add(place("b"), async (_, key) => {
        await Promise.resolve();
        if (tried.length > 0 && key === "b") {
          return { key: "a", status: "moved" };
        }
        tried.push(key);
        return { code: 503, status: "later" };
      });
      await settle(600_000);
      expect(tried).toStrictEqual(["b", "a", "a"]);
      expect(gaveUp).toHaveBeenCalledExactlyOnceWith(503);
    });
  });

  describe("when the service asks for time", () => {
    it("makes a newer one with the same key wait too", async () => {
      const line = new PushQueue();
      const [old, newer, last] = [busy(60_000), says(SENT), says(SENT)];
      line.add(place("a"), old);
      await settle();
      line.add(place("a"), newer);
      await settle(30_000);
      line.add(place("a"), last);
      await settle(29_999);
      expect(last).not.toHaveBeenCalled();
      await settle(1);
      expect(last).toHaveBeenCalledOnce();
      expect(old).toHaveBeenCalledOnce();
      expect(newer).not.toHaveBeenCalled();
    });

    it("makes one that came during the sending wait too", async () => {
      const line = new PushQueue();
      const ends: (() => void)[] = [];
      const old = vi.fn<() => Promise<Sent>>(
        async () =>
          await new Promise<Sent>((resolve) => {
            ends.push(() => {
              resolve({ after: 60_000, code: 429, status: "later" });
            });
          })
      );
      const newer = says(SENT);
      line.add(place("a"), old);
      await settle();
      line.add(place("a"), newer);
      ends[0]?.();
      await settle(59_999);
      expect(newer).not.toHaveBeenCalled();
      await settle(1);
      expect(newer).toHaveBeenCalledOnce();
    });

    it("still waits after the last try, and then lets go of the key", async () => {
      const line = new PushQueue();
      const [old, newer, last] = [busy(60_000), says(SENT), says(SENT)];
      line.add(place("a"), old);
      await settle(120_000);
      expect(old).toHaveBeenCalledTimes(3);
      line.add(place("a"), newer);
      await settle(59_999);
      expect(newer).not.toHaveBeenCalled();
      await settle(1);
      expect(newer).toHaveBeenCalledOnce();
      line.add(place("a"), last);
      await settle();
      expect(last).toHaveBeenCalledOnce();
    });

    it("holds nothing else", async () => {
      const line = new PushQueue();
      const other = says(SENT);
      line.add(place("a"), busy(60_000));
      await settle();
      line.add(place("b"), other);
      await settle();
      expect(other).toHaveBeenCalledOnce();
    });
  });

  it("stops with nothing waiting, and cuts short what was on its way", async () => {
    const line = new PushQueue();
    let cut = false;
    line.add(
      place("a"),
      async (signal) =>
        await new Promise<Sent>((resolve) => {
          signal.addEventListener("abort", () => {
            cut = true;
            resolve({ status: "later" });
          });
        })
    );
    const next = says({ status: "sent" });
    line.add(place("a"), next);
    await settle();
    await line.stop();
    line.add(place("b"), next);
    await settle(600_000);
    expect(cut).toBeTruthy();
    expect(next).not.toHaveBeenCalled();
  });

  it("tries nothing again once stopped, and gives nothing up for it", async () => {
    const gaveUp = vi.fn<(code: number | undefined) => void>();
    const line = new PushQueue({ gaveUp });
    // On its last try when the line stops.
    const cut = vi.fn<Attempt>(async (signal) => {
      if (cut.mock.calls.length === 3) {
        await endless(signal, "");
      }
      return { status: "later" };
    });
    line.add(place("cut"), cut);
    await settle(35_000);
    const first = vi.fn<Attempt>(async (signal) => {
      await endless(signal, "");
      return { status: "later" };
    });
    line.add(place("first"), first);
    const waits = says({ status: "later" });
    line.add(place("waits"), waits);
    await settle();
    await line.stop();
    await settle(600_000);
    expect(cut).toHaveBeenCalledTimes(3);
    expect(first).toHaveBeenCalledOnce();
    expect(waits).toHaveBeenCalledOnce();
    expect(gaveUp).not.toHaveBeenCalled();
  });
});

// How long a thousand take to leave while so many wait for a stuck service.
const cost = async (waiting: number): Promise<number> => {
  const line = new PushQueue();
  for (let i = 0; i < waiting; i += 1) {
    line.add({ key: `stuck ${i}`, service: "down" }, endless);
  }
  const start = performance.now();
  for (let i = 0; i < 1000; i += 1) {
    line.add(
      { key: `${i}`, service: "up" },
      async () => await Promise.resolve(SENT)
    );
  }
  // Not idle(): what the stuck service has never ends.
  await new Promise((resolve) => {
    line.add({ key: "last", service: "up" }, async () => {
      resolve(true);
      return await Promise.resolve(SENT);
    });
  });
  const took = performance.now() - start;
  await line.stop();
  return took;
};

// Sending one asks nothing of those that wait: it costs the same past none as
// past thousands. Taken against itself, on whatever machine this runs.
describe("a long line", () => {
  it("costs no more to send past", async () => {
    await cost(0);
    const long: number[] = [];
    const none: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      // One at a time, or they slow each other.
      // oxlint-disable-next-line no-await-in-loop
      long.push(await cost(9000));
      // oxlint-disable-next-line no-await-in-loop
      none.push(await cost(0));
    }
    expect(Math.min(...long)).toBeLessThan(Math.min(...none) * 5 + 20);
  });
});

describe("a notice whose reason changes while it waits", () => {
  // What the database would say, with nothing connected.
  class Devices extends PostgresPushDevices {
    readonly why = new Map<string, PushWhy>();

    constructor() {
      super(new Pool());
    }

    override async targets(id: string): Promise<PushTarget[]> {
      return [await this.still({ id })];
    }

    override async still({ id }: { id: string }): Promise<PushTarget> {
      return await Promise.resolve({
        keyHash: "key",
        lang: "en",
        personId: "bia",
        to: { auth: "", endpoint: ENDPOINT, p256dh: "" },
        why: this.why.get(id) ?? "message",
      });
    }
  }

  const FAILS: Sent = { code: 503, status: "later" };
  const LATER: Sent = { after: 60_000, code: 429, status: "later" };
  // What reached the service: when, for what reason and of which message,
  // told apart by its thread.
  let reached: string[];
  let answer: (tag: string) => Sent;
  let devices: Devices;
  let push: PostgresPush;
  const arrive = async (id: string, why: PushWhy): Promise<void> => {
    devices.why.set(id, why);
    push.arrived({
      message: { conversationId: "c", id, threadId: id },
      viewing: () => false,
    });
    await settle();
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    reached = [];
    devices = new Devices();
    push = new PostgresPush(devices, {
      brand: "Pomar",
      log: () => {},
      send: async (_, { tag, text: note }) => {
        const thread = /"threadId":"(?<id>\w+)"/u.exec(note);
        reached.push(`${Date.now() / 1000}s ${tag} ${thread?.groups?.id}`);
        return await Promise.resolve(answer(tag));
      },
    });
  });
  afterEach(async () => {
    await push.stop();
    vi.useRealTimers();
  });

  it("waits what the service asked for the reason it has now", async () => {
    answer = (tag) => (tag === "direct:c" ? LATER : FAILS);
    await arrive("older", "direct");
    await arrive("asked", "approval");
    devices.why.set("asked", "direct");
    answer = () => SENT;
    await settle(600_000);
    expect(reached).toStrictEqual([
      "0s direct:c older",
      "0s approval:c asked",
      "60s direct:c asked",
    ]);
  });

  it("leaves the telling to a newer one with that reason", async () => {
    answer = (tag) => (tag === "direct:c" ? LATER : FAILS);
    await arrive("asked", "approval");
    await arrive("newer", "direct");
    devices.why.set("asked", "direct");
    answer = () => SENT;
    await settle(600_000);
    expect(reached).toStrictEqual([
      "0s approval:c asked",
      "0s direct:c newer",
      "60s direct:c newer",
    ]);
  });

  it("holds only those with the reason the service last heard", async () => {
    answer = () => FAILS;
    await arrive("asked", "approval");
    devices.why.set("asked", "direct");
    answer = (tag) => (tag === "direct:c" ? LATER : SENT);
    await settle(5000);
    await arrive("next", "approval");
    await arrive("newer", "direct");
    answer = () => SENT;
    await settle(600_000);
    expect(reached).toStrictEqual([
      "0s approval:c asked",
      "5s direct:c asked",
      "5s approval:c next",
      "65s direct:c newer",
    ]);
  });
});
