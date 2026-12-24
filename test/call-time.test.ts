// How long whoever asked a model waits for it (src/core/ai/call-time.ts): its
// own time, and apart from it what it waits for its turn in a subscription.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CallTime, oneCall } from "../src/core/ai/call-time";

const SECOND = 1000;
const half = (): number => 50;

describe("the time a call to a model has", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is 45 seconds for one that doesn't wait for a turn", () => {
    const { signal } = oneCall();
    vi.advanceTimersByTime(45 * SECOND - 1);
    expect(signal.aborted).toBeFalsy();
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBeTruthy();
  });

  it("leaves out what it waits for its turn", () => {
    const { signal, waits } = oneCall();
    vi.advanceTimersByTime(5 * SECOND);
    waits(true);
    vi.advanceTimersByTime(170 * SECOND);
    waits(false);
    vi.advanceTimersByTime(40 * SECOND - 1);
    expect(signal.aborted).toBeFalsy();
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBeTruthy();
  });

  it("has a limit for the wait too", () => {
    const { signal, waits } = oneCall();
    waits(true);
    vi.advanceTimersByTime(180 * SECOND - 1);
    expect(signal.aborted).toBeFalsy();
    vi.advanceTimersByTime(1);
    expect(signal.aborted).toBeTruthy();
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
