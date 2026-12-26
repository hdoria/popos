// Where a conversation opens again when the message someone was reading may be gone. The screen itself, in a browser, is
// in test/conversation-return-ui.test.ts.
import { describe, expect, it } from "vitest";

import { returnTo } from "../src/renderer/src/return-place";
import { lineKey, shownMessages } from "../src/renderer/src/routine-runs";
import type { Shown } from "../src/renderer/src/routine-runs";
import type { Message } from "../src/shared/types";

const said = (at: number): Message => ({
  at,
  author: { id: "raven", kind: "person" },
  conversationId: "garden",
  id: `m${at}`,
  text: `Message ${at}`,
});
const quiet = (at: number): Message => ({
  ...said(at),
  author: { id: "seeds", kind: "routine" },
  noNews: true,
});
const rows = (...messages: Message[]): Shown[] => shownMessages(messages, []);
const saved = { at: 5, id: "m5", next: "m6", offset: -30 };
const whole = { asks: 0, cut: false };

describe("the place a conversation goes back to", () => {
  it("is the message itself, as far down the screen as it was", () => {
    expect(
      returnTo(rows(said(4), said(5), said(6)), saved, { asks: 2, cut: true })
    ).toStrictEqual({ id: "m5", offset: -30 });
  });

  it("is not known while the message can be further back", () => {
    const further = rows(said(6), said(7));
    expect(returnTo(further, saved, { asks: 2, cut: true })).toBeUndefined();
    expect(returnTo(further, saved, { asks: 1, cut: true })).toStrictEqual({
      id: "m6",
      offset: 0,
    });
  });

  it("is the message that came after it, once it is gone", () => {
    expect(
      returnTo(rows(said(3), said(4), said(6), said(7)), saved, whole)
    ).toStrictEqual({ id: "m6", offset: 0 });
  });

  it("is the nearest one said after it when the next is gone too, and the one before when all of those are", () => {
    expect(
      returnTo(rows(said(3), said(8), said(9)), saved, whole)
    ).toStrictEqual({ id: "m8", offset: 0 });
    expect(returnTo(rows(said(3), said(4)), saved, whole)).toStrictEqual({
      id: "m4",
      offset: 0,
    });
    expect(returnTo(rows(said(8), said(9)), saved, whole)).toStrictEqual({
      id: "m8",
      offset: 0,
    });
  });

  it("is the end when what is here does not go back that far, after asking for the message and for the next one", () => {
    const later = rows(said(80), said(90));
    expect(returnTo(later, saved, { asks: 1, cut: true })).toBeUndefined();
    expect(returnTo(later, saved, { asks: 0, cut: true })).toBe("end");
    expect(returnTo([], saved, whole)).toBe("end");
  });

  it("is the end for a place kept before the next one and the hour were", () => {
    const before = { id: "m5", offset: -30 };
    expect(returnTo(rows(said(4), said(6)), before, whole)).toBe("end");
    expect(
      returnTo(rows(said(4), said(6)), before, { asks: 1, cut: true })
    ).toBe("end");
  });

  it("is the line of a routine's runs that has the message, whichever run names it", () => {
    const line = { at: 5, id: lineKey("m5"), next: "m9", offset: -10 };
    expect(
      returnTo(rows(said(1), quiet(5), quiet(6), said(9)), line, whole)
    ).toStrictEqual({ id: lineKey("m5"), offset: -10 });
    expect(
      returnTo(rows(said(1), quiet(4), quiet(5), said(9)), line, whole)
    ).toStrictEqual({ id: lineKey("m4"), offset: 0 });
  });

  it("is that line still when the run that names it is gone and others are not", () => {
    const line = { at: 5, id: lineKey("m5"), next: "m9", offset: -10 };
    expect(
      returnTo(rows(said(1), quiet(6), quiet(7), said(9)), line, whole)
    ).toStrictEqual({ id: lineKey("m6"), offset: 0 });
    expect(returnTo(rows(said(1), said(9)), line, whole)).toStrictEqual({
      id: "m9",
      offset: 0,
    });
  });

  it("is a line of runs that came after, by any run of it", () => {
    const before = { ...saved, next: lineKey("m7") };
    expect(
      returnTo(rows(said(1), quiet(6), quiet(7), said(9)), before, whole)
    ).toStrictEqual({ id: lineKey("m6"), offset: 0 });
  });
});
