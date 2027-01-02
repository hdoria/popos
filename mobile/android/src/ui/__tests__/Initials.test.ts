import { createElement } from "react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, test, vi } from "vitest";

// The page is held to the same names (test/initials-ui.test.tsx).
import CASES from "../../../../initials-cases.json";
import { YouGlyph } from "../../app/TabBar";
import { firstLetter } from "../../core/Initials";
import { Person } from "../../core/Models";
import { clearScreen, onScreen } from "../../screens/__tests__/onScreen";
import { PersonFace } from "../Components";

const named = vi.hoisted(
  () =>
    (...names: string[]): Record<string, string> =>
      Object.fromEntries(names.map((name) => [name, name]))
);
// The pictures of the app are only read by the phone's own bundler.
await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  createRequire(import.meta.url).extensions[".png"] = () => null;
});
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  ...(await import("../../screens/__tests__/onScreen")).hooks,
}));
vi.mock("react-native", () => ({
  ...named("Pressable", "ScrollView", "Text", "View"),
  Platform: { OS: "android" },
}));
vi.mock("react-native-svg", () => ({
  ...named("Line", "Rect"),
  default: "Svg",
}));
vi.mock("expo-image", () => named("Image"));
vi.mock("../Avatars", () => named("DrawnAgent"));
vi.mock("../Design", () => ({ ...named("Icon", "WorkingRing"), Icons: {} }));
vi.mock("../L10n", () => ({ t: (text: string) => text }));
vi.mock("../Theme", () => ({
  Theme: {},
  alpha: () => "",
  body: () => ({}),
  display: () => ({}),
  softShadow: () => ({}),
  useTheme: () => ({}),
}));

const someone = (name: string): Person => Person.decode({ id: "b", name });
const written = (face: ReactElement): unknown[] =>
  onScreen(face)
    .filter(({ type }) => type === "Text")
    .map(({ props: { children } }) => children);

beforeEach(clearScreen);

describe("who has no picture", () => {
  it.each(CASES)("is $initials when called $name", ({ initials, name }) => {
    const face = createElement(PersonFace, { person: someone(name) });
    expect(written(face)).toStrictEqual([initials]);
  });

  it.each(CASES)("is $first on the tab bar when called $name", (one) => {
    const person = someone(one.name);
    const glyph = createElement(YouGlyph, { color: "", person });
    expect(written(glyph)).toStrictEqual([one.first]);
  });

  it("is a question mark with no name, and a drawing on the tab bar", () => {
    for (const person of [null, someone("")]) {
      const face = createElement(PersonFace, { person });
      const glyph = createElement(YouGlyph, { color: "", person });
      expect(written(face)).toStrictEqual(["?"]);
      expect(onScreen(glyph).map(({ type }) => type)).toStrictEqual(["Icon"]);
    }
  });
});

/** Every sign of Unicode that is one of these. */
const signs = (of: RegExp): string[] =>
  Array.from({ length: 0x11_00_00 }, (_, code) => code)
    .filter((code) => code < 0xd8_00 || code > 0xdf_ff)
    .map((code) => String.fromCodePoint(code))
    .filter((sign) => of.test(sign));
const EMOJI = signs(/\p{Extended_Pictographic}/u);
const HALVES = signs(/\p{Regional_Indicator}/u);
const TONES = signs(/\p{Emoji_Modifier}/u);

// The Node that runs this has Intl.Segmenter, and the phone doesn't: the app can only be measured by it.
test.each([
  ["an emoji", EMOJI],
  ["an emoji in color", EMOJI.map((sign) => `${sign}\uFE0F`)],
  ["a skin tone", TONES.flatMap((tone) => [`👋${tone}`, `👩${tone}`])],
  ["a family", EMOJI.map((sign) => `👩🏽\u200D${sign}`)],
  ["a flag", HALVES.flatMap((one) => HALVES.map((two) => one + two))],
])("takes all of %s, as Intl.Segmenter does", (_, drawings) => {
  const counted = new Intl.Segmenter("en", { granularity: "grapheme" });
  const cut = drawings.filter((drawing) => {
    const name = `${drawing}🌻Ana`;
    return firstLetter(name) !== [...counted.segment(name)][0]?.segment;
  });
  expect(drawings.length).toBeGreaterThan(9);
  expect(cut).toStrictEqual([]);
});
