// How long whoever asked a model waits for it (src/core/ai/call-time.ts): its
// own time, and apart from it what it waits for its turn in a subscription.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { askOnce, CallTime } from "../src/core/ai/call-time";
import type { ReplyOutcome, ReplyRequest } from "../src/core/ai/service";

const SECOND = 1000;
const half = (): number => 50;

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
