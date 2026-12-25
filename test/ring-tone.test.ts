// The sound of being called (src/renderer/src/ring-tone.ts) ends by itself: with
// the server gone, nobody tells the page that the call did.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ringTone } from "../src/renderer/src/ring-tone";
import { CALLS } from "../src/shared/calls";

const noop = (): void => {};
const ramp = { exponentialRampToValueAtTime: noop, setValueAtTime: noop };
const node = {
  connect: () => node,
  frequency: { value: 0 },
  gain: ramp,
  start: noop,
  stop: noop,
};
const context = {
  close: vi.fn<() => Promise<void>>(async () => {
    await Promise.resolve();
  }),
  createGain: () => node,
  createOscillator: vi.fn<() => typeof node>(() => node),
  currentTime: 0,
  resume: async () => {
    await Promise.resolve();
    context.state = "running";
  },
  state: "running",
};
const notes = (): number => context.createOscillator.mock.calls.length;

describe("the sound of being called", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    // oxlint-disable-next-line eslint/prefer-arrow-callback -- made with `new`, which an arrow refuses
    const made = vi.fn<() => object>(function made() {
      return context;
    });
    vi.stubGlobal("AudioContext", made);
    vi.stubGlobal("window", { AudioContext: made });
    context.state = "running";
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("rings until stopped", () => {
    const stop = ringTone();
    vi.advanceTimersByTime(6000);
    const heard = notes();
    expect(heard).toBeGreaterThan(2);
    stop?.();
    vi.advanceTimersByTime(10_000);
    expect(notes()).toBe(heard);
    expect(context.close).toHaveBeenCalledOnce();
  });

  it("rings no longer than a call does", () => {
    ringTone();
    vi.advanceTimersByTime(CALLS.ringMs + 3000);
    const heard = notes();
    vi.advanceTimersByTime(600_000);
    expect(notes()).toBe(heard);
  });

  it("starts as soon as the browser lets the page be heard", async () => {
    context.state = "suspended";
    ringTone();
    expect(notes()).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(notes()).toBeGreaterThan(0);
  });
});
