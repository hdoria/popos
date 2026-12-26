// How long whoever asked a model waits for it (src/core/ai/call-time.ts): its
// own time, and apart from it what it waits for its turn in a subscription.
import { once } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { askAloud, askOnce, CallTime } from "../src/core/ai/call-time";
import type { ReplyOutcome, ReplyRequest } from "../src/core/ai/service";

const SECOND = 1000;
const half = (): number => 50;
const pass = async (ms: number): Promise<void> => {
  // oxlint-disable-next-line promise/avoid-new -- on the clock of the test
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
};

// A question to a service that answers only when told to.
const asked = (stop?: AbortSignal) => {
  let sent: { request: ReplyRequest; signal: AbortSignal } | undefined;
  const service: { says?: (outcome: ReplyOutcome) => void } = {};
  const settled = new Promise<ReplyOutcome>((resolve) => {
    service.says = resolve;
  });
  const answer = askOnce(
    {
      model: "fake",
      reply: async (request, signal) => {
        sent = { request, signal };
        return await settled;
      },
    },
    { input: [], instructions: "", maxOutputTokens: 1 },
    stop
  );
  const now = () => {
    if (sent === undefined) {
      throw new Error("Nothing was asked");
    }
    return sent;
  };
  return {
    answer,
    says: (outcome: ReplyOutcome) => service.says?.(outcome),
    signal: () => now().signal,
    waits: (waiting: boolean) => now().request.waits?.(waiting),
  };
};

describe("the time a call to a model has", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is 45 seconds for one that doesn't wait for a turn", async () => {
    const { answer, signal } = asked();
    vi.advanceTimersByTime(45 * SECOND - 1);
    expect(signal().aborted).toBeFalsy();
    vi.advanceTimersByTime(1);
    expect(signal().aborted).toBeTruthy();
    // The service never answers, and whoever asked goes on.
    await expect(answer).resolves.toStrictEqual({
      ok: false,
      reason: "timeout",
    });
  });

  it("leaves out what it waits for its turn", async () => {
    const { answer, says, signal, waits } = asked();
    vi.advanceTimersByTime(5 * SECOND);
    waits(true);
    vi.advanceTimersByTime(170 * SECOND);
    waits(false);
    vi.advanceTimersByTime(40 * SECOND - 1);
    expect(signal().aborted).toBeFalsy();
    says({ cut: false, ok: true, text: "Hi" });
    await expect(answer).resolves.toMatchObject({ text: "Hi" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still ends after the turn came, in its own time", () => {
    const { signal, waits } = asked();
    vi.advanceTimersByTime(5 * SECOND);
    waits(true);
    vi.advanceTimersByTime(100 * SECOND);
    waits(false);
    vi.advanceTimersByTime(40 * SECOND);
    expect(signal().aborted).toBeTruthy();
  });

  it("has a limit for the wait too", () => {
    const { signal, waits } = asked();
    waits(true);
    // Three others ahead of it, each with the longest call there is.
    vi.advanceTimersByTime(3 * 180 * SECOND - 1);
    expect(signal().aborted).toBeFalsy();
    vi.advanceTimersByTime(1);
    expect(signal().aborted).toBeTruthy();
  });

  it("ends when whoever asked gives up", async () => {
    const stop = new AbortController();
    const { answer, signal } = asked(stop.signal);
    stop.abort();
    expect(signal().aborted).toBeTruthy();
    await expect(answer).resolves.toMatchObject({ ok: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts every wait of one answer toward the same limit", () => {
    const over = vi.fn<() => void>();
    const time = new CallTime(100, over);
    time.start(half);
    time.waits(true);
    vi.advanceTimersByTime(70);
    time.waits(false);
    time.end();
    expect(time.waited).toBe(70);

    time.start(half);
    time.waits(true);
    vi.advanceTimersByTime(29);
    expect(over).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(over).toHaveBeenCalledOnce();
  });

  it("tells the longest wait from the longest a call took", () => {
    const time = new CallTime(1000, vi.fn<() => void>());
    for (const [before, waiting, after] of [
      [10, 70, 20],
      [5, 40, 40],
      [0, 0, 15],
    ] as const) {
      time.start(() => 500);
      vi.advanceTimersByTime(before);
      time.waits(true);
      vi.advanceTimersByTime(waiting);
      time.waits(false);
      vi.advanceTimersByTime(after);
      time.end();
    }
    expect(time).toMatchObject({ longestTurn: 70, slowest: 45, waited: 110 });
  });

  it("leaves no timer behind once the call ended, whatever it is told after", () => {
    const over = vi.fn<() => void>();
    const time = new CallTime(100, over);
    time.start(half);
    time.end();
    time.waits(true);
    time.waits(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(time.waited).toBe(0);
  });
});

describe("an answer someone listens for", () => {
  const LIMITS = { firstWordMs: 8 * SECOND, silenceMs: 25 * SECOND };
  const SAID: ReplyOutcome = { cut: false, ok: true, text: "Hi there" };
  const LATE = { outcome: { ok: false, reason: "timeout" }, said: false };

  // Each time the model is asked, `does` says what comes of it. One that does
  // nothing ends with its signal, by a name of its own.
  const listens = (
    does: (
      request: ReplyRequest,
      time: number
    ) => Promise<ReplyOutcome | undefined>,
    account?: string
  ) => {
    const stop = new AbortController();
    const wrote = vi.fn<(text: string) => void>();
    let times = 0;
    const answer = askAloud(
      {
        ...(account === undefined ? {} : { account }),
        model: "fake",
        reply: async (request, signal) => {
          times += 1;
          const over = once(signal, "abort");
          const outcome = await Promise.race([does(request, times), over]);
          return outcome === undefined || Array.isArray(outcome)
            ? { ok: false, reason: "unavailable" }
            : outcome;
        },
      },
      { input: [], instructions: "", maxOutputTokens: 1, wrote },
      LIMITS,
      stop.signal
    );
    return { answer, stop, times: () => times, wrote };
  };
  const never = async (): Promise<ReplyOutcome> => {
    await once(new EventTarget(), "never");
    return SAID;
  };
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is asked for once more when it doesn't start, and never a third time", async () => {
    const { answer, times } = listens(never);
    await vi.advanceTimersByTimeAsync(8 * SECOND - 1);
    expect(times()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(times()).toBe(2);
    await vi.advanceTimersByTimeAsync(8 * SECOND);
    await expect(answer).resolves.toStrictEqual(LATE);
    expect(times()).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is asked for once of a subscription, however long its turn and its start", async () => {
    const { answer, times } = listens(async ({ waits, wrote }) => {
      waits?.(true);
      await pass(10 * SECOND);
      waits?.(false);
      await pass(12 * SECOND);
      wrote?.("Hi");
      await pass(20 * SECOND);
      return SAID;
    }, "plan");
    await vi.advanceTimersByTimeAsync(42 * SECOND);
    await expect(answer).resolves.toStrictEqual({ outcome: SAID, said: true });
    expect(times()).toBe(1);
  });

  it("is given up once, after all the silence there may be, also in the queue", async () => {
    const { answer, times } = listens(async ({ waits }) => {
      waits?.(true);
      return await never();
    }, "plan");
    await vi.advanceTimersByTimeAsync(25 * SECOND);
    await expect(answer).resolves.toStrictEqual(LATE);
    expect(times()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("doesn't count a turn it waits for as a model that doesn't start", async () => {
    const { answer, times } = listens(async ({ waits, wrote }) => {
      waits?.(true);
      await pass(15 * SECOND);
      waits?.(false);
      await pass(7 * SECOND);
      wrote?.("Hi");
      return SAID;
    });
    await vi.advanceTimersByTimeAsync(22 * SECOND);
    await expect(answer).resolves.toStrictEqual({ outcome: SAID, said: true });
    expect(times()).toBe(1);
  });

  it("isn't asked for again once its first word came", async () => {
    const { answer, times, wrote } = listens(async (request) => {
      await pass(5 * SECOND);
      request.wrote?.("Hi");
      await pass(30 * SECOND);
      return { ok: false, reason: "network" };
    });
    await vi.advanceTimersByTimeAsync(35 * SECOND);
    await expect(answer).resolves.toStrictEqual({
      outcome: { ok: false, reason: "network" },
      said: true,
    });
    expect(times()).toBe(1);
    expect(wrote.mock.calls).toStrictEqual([["Hi"]]);
  });

  it("isn't asked for again when the service says what went wrong", async () => {
    const { answer, times } = listens(
      async () => await Promise.resolve({ ok: false, reason: "network" })
    );
    await expect(answer).resolves.toStrictEqual({
      outcome: { ok: false, reason: "network" },
      said: false,
    });
    expect(times()).toBe(1);
  });

  it("ends when whoever listens speaks, the first time or the second", async () => {
    const first = listens(never);
    first.stop.abort();
    await expect(first.answer).resolves.toMatchObject({ said: false });
    expect(first.times()).toBe(1);

    const second = listens(never);
    await vi.advanceTimersByTimeAsync(9 * SECOND);
    second.stop.abort();
    await expect(second.answer).resolves.toMatchObject({ said: false });
    expect(second.times()).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
