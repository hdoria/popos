/** What is seen as one letter, as the page counts it: src/renderer/src/initials.ts says what each part is for. */
const LETTER =
  /(?:\p{Regional_Indicator}{2}|.)(?:[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u0E33\u0EB3\u200D]|(?<=\u200D)\p{Extended_Pictographic}|(?<=[\u094D\u09CD\u0ACD\u0B4D\u0C4D\u0D4D])\p{L})*/u;

/**
 * The first letter of a word. `word[0]` is half of an emoji, and Hermes has no Intl.Segmenter, though the Node that runs
 * the tests does. The iPhone does it by itself (People.swift), and mobile/initials-cases.json has what they show.
 */
export const firstLetter = (word: string): string =>
  LETTER.exec(word)?.[0] ?? "";
