/**
 * What is seen as one letter: a sign, or the two halves of a flag, and what is seen as part of it. That is its accents
 * (two vowels, of Thai and of Lao, are kept as letters), the tone of a skin, the letters inside some flags, what a joiner
 * brings to an emoji (a family) and what a virama brings to a letter (Hindi and its neighbors). Intl.Segmenter knows all
 * of it, but Firefox only has it since version 125, and the engine of the Android app doesn't. The app has this same
 * count (mobile/android/src/core/Initials.ts), the iPhone does it by itself (People.swift), and
 * mobile/initials-cases.json has what they show.
 */
const LETTERS =
  /(?:\p{Regional_Indicator}{2}|.)(?:[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u0E33\u0EB3\u200D]|(?<=\u200D)\p{Extended_Pictographic}|(?<=[\u094D\u09CD\u0ACD\u0B4D\u0C4D\u0D4D])\p{L})*/gu;

/** The first letters of a text, one when it isn't said how many. `text[0]` is half of an emoji. */
export const firstLetters = (text: string, count = 1): string =>
  (text.match(LETTERS) ?? []).slice(0, count).join("");

/** The first letter of each of the first two words of a name, in capitals. Nothing, when it has none. */
export const initialsOf = (name: string): string =>
  name
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => firstLetters(word).toUpperCase())
    .join("");
