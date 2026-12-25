// When the words of an answer being written show (src/core/postgres/reply-drafts.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReplyDrafts } from "../src/core/postgres/reply-drafts";

const EVERY = 1000;

const setup = (stands = vi.fn<() => Promise<boolean>>()) => {
  const drafts = new ReplyDrafts();
  const lost = vi.fn<() => void>();
  const seen: string[] = [];
  const draft = drafts.open("r", {
    every: EVERY,
    limit: 20,
    lost,
    shown: (text) => {
      seen.push(text);
    },
    stands,
  });
  return { draft, drafts, lost, seen, stands };
};
const passes = async (ms = EVERY): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
const yes = () => vi.fn<() => Promise<boolean>>().mockResolvedValue(true);

describe("the words of an answer being written", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows them together, once in a while, and asks before each time", async () => {
    const d = setup(yes());
    d.draft.wrote(" Good");
    d.draft.wrote(" Good mor");
    await passes(EVERY - 1);
    expect(d.seen).toStrictEqual([]);
    await passes(1);
    d.draft.wrote("Good morning");
    await passes();
    await passes(EVERY * 5);
    expect(d.seen).toStrictEqual(["Good mor", "Good morning"]);
    expect(d.stands).toHaveBeenCalledTimes(2);
  });

  it("shows no more than an answer may have", async () => {
    const d = setup(yes());
    d.draft.wrote("x".repeat(20));
    await passes();
    d.draft.wrote("x".repeat(30));
    await passes(EVERY * 3);
    expect(d.seen).toStrictEqual(["x".repeat(20)]);
  });

  it("takes them back at once when the person may no longer have them", async () => {
    const d = setup(yes());
    d.draft.wrote("Good");
    await passes();
    d.stands.mockResolvedValue(false);
    d.draft.wrote("Good morning");
    await passes();
    expect(d.lost).toHaveBeenCalledOnce();
    expect(d.drafts.get("r")).toBeUndefined();
    d.draft.wrote("Good morning, Ana");
    await passes(EVERY * 3);
    expect(d.seen).toStrictEqual(["Good"]);
    expect(d.stands).toHaveBeenCalledTimes(2);
  });

  it("shows nothing while nothing can tell, and asks again", async () => {
    const d = setup(yes());
    d.stands.mockRejectedValueOnce(new Error("the database is away"));
    d.draft.wrote("Good");
    await passes();
    expect(d.seen).toStrictEqual([]);
    expect(d.lost).not.toHaveBeenCalled();
    await passes();
    expect(d.seen).toStrictEqual(["Good"]);
  });

  it("shows nothing more once closed, whatever was on its way", async () => {
    const d = setup();
    const answers: ((stands: boolean) => void)[] = [];
    // oxlint-disable-next-line promise/avoid-new -- the test says when it is answered
    const asked = new Promise<boolean>((resolve) => {
      answers.push(resolve);
    });
    d.stands.mockReturnValue(asked);
    d.draft.wrote("Good");
    await passes();
    expect(d.draft.close()).toBeFalsy();
    answers[0]?.(false);
    d.draft.wrote("Good morning");
    await passes(EVERY * 3);
    expect(d.seen).toStrictEqual([]);
    expect(d.lost).not.toHaveBeenCalled();
    expect(d.stands).toHaveBeenCalledOnce();
  });

  it("leaves nothing of a call that ended without closing them", async () => {
    const d = setup(yes());
    d.draft.wrote("Good");
    await passes();
    d.draft.wrote("Good morning");
    d.drafts.end("r");
    await passes(EVERY * 3);
    expect(d.drafts.get("r")).toBeUndefined();
    expect(d.seen).toStrictEqual(["Good"]);
    expect(d.draft.close()).toBeFalsy();
  });

  it("says whether anything had shown, and drops words that were started over", async () => {
    const d = setup(yes());
    d.draft.wrote("Good");
    await passes();
    d.draft.wrote("");
    await passes();
    expect(d.seen).toStrictEqual(["Good", ""]);
    expect(d.draft.close()).toBeTruthy();
    expect(d.drafts.get("r")).toBeUndefined();
  });
});
