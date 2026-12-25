// Turns for openings (src/server/opening-turns.ts): how many at once, in what
// order, and that a turn always comes back.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { turns } from "../src/server/opening-turns";

const LONG = 60_000;

// The promises already settled run before this one does.
const settle = async (): Promise<void> => {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
};

describe(turns, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("lets in as many as it was told, and the rest in the order they came", async () => {
    const two = turns(2);
    const order: string[] = [];
    const gives = new Map<string, () => void>();
    const ask = async (name: string): Promise<void> => {
      gives.set(name, await two.take(LONG));
      order.push(name);
    };
    const all = ["a", "b", "c", "d"].map(ask);
    await settle();
    expect(order).toStrictEqual(["a", "b"]);

    gives.get("b")?.();
    await settle();
    expect(order).toStrictEqual(["a", "b", "c"]);

    gives.get("a")?.();
    await settle();
    expect(order).toStrictEqual(["a", "b", "c", "d"]);

    gives.get("c")?.();
    gives.get("d")?.();
    await Promise.all(all);
  });

  it("counts a turn given back twice as one", async () => {
    const one = turns(1);
    const first = await one.take(LONG);
    let entered = 0;
    const later = [1, 2].map(async () => {
      const give = await one.take(LONG);
      entered += 1;
      return give;
    });
    first();
    first();
    await settle();
    expect(entered).toBe(1);

    const second = await later[0];
    second?.();
    const third = await later[1];
    third?.();
    expect(entered).toBe(2);
  });

  it("is free again for whoever comes after everyone gave theirs back", async () => {
    const one = turns(1);
    const first = await one.take(LONG);
    first();
    let entered = 0;
    const next = one.take(LONG).then((give) => {
      entered += 1;
      return give;
    });
    await settle();
    expect(entered).toBe(1);
    (await next)();
  });

  it("takes back a turn kept past its limit, once", async () => {
    const one = turns(1);
    const stuck = await one.take(1000);
    let entered = 0;
    const waiting = [1, 2].map(async () => {
      const give = await one.take(LONG);
      entered += 1;
      return give;
    });
    await settle();
    expect(entered).toBe(0);

    vi.advanceTimersByTime(1000);
    await settle();
    expect(entered).toBe(1);

    // What kept it too long ends at last: the turn it no longer has is not given twice.
    stuck();
    await settle();
    expect(entered).toBe(1);

    (await waiting[0])?.();
    (await waiting[1])?.();
    expect(entered).toBe(2);
  });
});
