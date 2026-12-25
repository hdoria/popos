// Turns for openings (src/server/opening-turns.ts): how many at once, whose
// turn it is, and that a turn always comes back.
/* oxlint-disable no-await-in-loop -- turns are given back one after another */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { turns } from "../src/server/opening-turns";
import type { Give, Turns } from "../src/server/opening-turns";

const LONG = 60_000;

// The promises already settled run before this one does.
const settle = async (): Promise<void> => {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
};

// Who was let in, in order, and what gives each turn back ("ana 2": that
// person's second).
const line = (some: Turns, limitMs = LONG) => {
  const order: string[] = [];
  const gives = new Map<string, Give>();
  const asked = new Map<string, number>();
  return {
    ask: (who: string): void => {
      const nth = (asked.get(who) ?? 0) + 1;
      asked.set(who, nth);
      const name = nth === 1 ? who : `${who} ${nth}`;
      const enter = async (): Promise<void> => {
        gives.set(name, await some.take(who, limitMs));
        order.push(name);
      };
      void enter();
    },
    give: async (name: string, unused?: boolean): Promise<void> => {
      gives.get(name)?.(unused);
      await settle();
    },
    order,
  };
};

describe(turns, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("lets in as many as it was told, and the rest in the order they came", async () => {
    const two = line(turns(2));
    for (const who of ["ana", "bia", "caio", "dora"]) {
      two.ask(who);
    }
    await settle();
    expect(two.order).toStrictEqual(["ana", "bia"]);

    await two.give("bia");
    expect(two.order).toStrictEqual(["ana", "bia", "caio"]);

    await two.give("ana");
    expect(two.order).toStrictEqual(["ana", "bia", "caio", "dora"]);
  });

  it("gives one person one turn at a time, though a turn is free", async () => {
    const two = line(turns(2));
    two.ask("ana");
    two.ask("ana");
    await settle();
    expect(two.order).toStrictEqual(["ana"]);

    two.ask("bia");
    await settle();
    expect(two.order).toStrictEqual(["ana", "bia"]);

    await two.give("ana");
    expect(two.order).toStrictEqual(["ana", "bia", "ana 2"]);
  });

  it("goes round between people, so many pages of one person stand in line once", async () => {
    const one = line(turns(1));
    for (const who of ["ana", "ana", "ana", "bia", "caio"]) {
      one.ask(who);
    }
    await settle();
    expect(one.order).toStrictEqual(["ana"]);

    for (const name of ["ana", "bia", "caio", "ana 2"]) {
      await one.give(name);
    }
    expect(one.order).toStrictEqual(["ana", "bia", "caio", "ana 2", "ana 3"]);
  });

  it("hands a turn nobody used to the same person's next, or to the next person", async () => {
    const one = line(turns(1));
    // Bia's first left while she waited, and she came back behind Caio.
    for (const who of ["ana", "bia", "caio", "bia", "dora"]) {
      one.ask(who);
    }
    await settle();
    await one.give("ana");
    await one.give("bia", true);
    expect(one.order).toStrictEqual(["ana", "bia", "bia 2"]);

    await one.give("bia 2");
    await one.give("caio", true);
    expect(one.order).toStrictEqual(["ana", "bia", "bia 2", "caio", "dora"]);
  });

  it("counts a turn given back twice as one", async () => {
    const one = line(turns(1));
    for (const who of ["ana", "bia", "caio"]) {
      one.ask(who);
    }
    await settle();
    await one.give("ana");
    await one.give("ana");
    expect(one.order).toStrictEqual(["ana", "bia"]);

    await one.give("bia");
    expect(one.order).toStrictEqual(["ana", "bia", "caio"]);
  });

  it("takes back a turn kept past its limit, once", async () => {
    const one = line(turns(1), 1000);
    for (const who of ["ana", "bia", "caio"]) {
      one.ask(who);
    }
    await settle();
    expect(one.order).toStrictEqual(["ana"]);

    vi.advanceTimersByTime(1000);
    await settle();
    expect(one.order).toStrictEqual(["ana", "bia"]);

    // What kept it too long ends at last: the turn it no longer has is not given twice.
    await one.give("ana");
    expect(one.order).toStrictEqual(["ana", "bia"]);
  });

  it("starts no turn while it is told not to, and starts them once told that changed", async () => {
    let open = false;
    const some = turns(2, () => open);
    const held = line(some);
    held.ask("ana");
    held.ask("bia");
    await settle();
    expect(held.order).toStrictEqual([]);

    open = true;
    some.wake();
    await settle();
    expect(held.order).toStrictEqual(["ana", "bia"]);
  });

  it("says whether a person has someone in line", async () => {
    const some = turns(1);
    const one = line(some);
    one.ask("ana");
    await settle();
    // Ana's is being done, not waiting.
    expect(some.waits("ana")).toBeFalsy();

    one.ask("ana");
    one.ask("bia");
    await settle();
    expect(some.waits("ana")).toBeTruthy();
    expect(some.waits("bia")).toBeTruthy();
    expect(some.waits("caio")).toBeFalsy();

    await one.give("ana");
    await one.give("bia");
    expect(some.waits("ana")).toBeFalsy();
  });

  it("holds back only the person it is told to, who keeps their place", async () => {
    const heldBack = new Set(["ana"]);
    const some = turns(1, (who) => !heldBack.has(who));
    const one = line(some);
    for (const who of ["ana", "bia", "caio"]) {
      one.ask(who);
    }
    await settle();
    expect(one.order).toStrictEqual(["bia"]);

    heldBack.clear();
    some.wake();
    await one.give("bia");
    expect(one.order).toStrictEqual(["bia", "ana"]);
  });
});
