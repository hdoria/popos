// The letters a PDF of ours can write, with no font inside the file: the ones in the fonts every reader of PDFs has,
// by the widths Adobe publishes for them. They are those of Windows-1252, for the languages of western Europe. More
// are in some readers' fonts, but a browser without them draws nothing in their place, so a text with any other
// letter goes out as a Word document instead (postgres/made-files.ts), never with holes in it.

import { lettersOf } from "./blocks";

export type Font = "bold" | "code" | "regular";

export const CODE_WIDTH = 600;
export const FIRST_CODE = 32;

// By code, of 1,000 per size: Helvetica and Helvetica Bold. Courier's letters are all CODE_WIDTH.
const REGULAR =
  "278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584 0 556 0 222 556 333 1000 556 556 333 1000 667 333 1000 0 611 0 0 222 222 333 333 350 556 1000 333 1000 500 333 944 0 500 667 278 333 556 556 556 556 260 556 333 737 370 556 584 333 737 333 400 584 333 333 333 556 537 278 333 333 365 556 834 834 834 611 667 667 667 667 667 667 1000 722 667 667 667 667 278 278 278 278 722 722 778 778 778 778 778 584 778 722 722 722 722 667 667 611 556 556 556 556 556 556 889 500 556 556 556 556 278 278 278 278 556 556 556 556 556 556 556 584 611 556 556 556 556 500 556 500";
const BOLD =
  "278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 611 611 389 556 333 611 556 778 556 556 500 389 280 389 584 0 556 0 278 556 500 1000 556 556 333 1000 667 333 1000 0 611 0 0 278 278 500 500 350 556 1000 333 1000 556 333 944 0 500 667 278 333 556 556 556 556 280 556 333 737 370 556 584 333 737 333 400 584 333 333 333 611 556 278 333 333 365 556 834 834 834 611 722 722 722 722 722 722 1000 722 667 667 667 667 278 278 278 278 722 722 778 778 778 778 778 584 778 722 722 722 722 667 667 611 556 556 556 556 556 556 889 556 556 556 556 556 278 278 278 278 611 611 611 611 611 611 611 584 611 611 611 611 611 556 611 556";
const numbers = (list: string): number[] => list.split(" ").map(Number);
const WIDTHS = { bold: numbers(BOLD), regular: numbers(REGULAR) };

// The codes from 128 to 159, with a space where there is no letter. The other ones are the letters' own numbers.
const MIDDLE = "€ ‚ƒ„…†‡ˆ‰Š‹Œ Ž  ‘’“”•\u2013\u2014˜™š›œ žŸ";
const codes = new Map<string, number>();
for (let code = FIRST_CODE; code < 256; code += 1) {
  if (code < 127 || code > 160) {
    codes.set(String.fromCodePoint(code), code);
  }
}
for (const [i, letter] of lettersOf(MIDDLE).entries()) {
  if (letter !== " ") {
    codes.set(letter, 128 + i);
  }
}
// Only says where a word may break, and is drawn by nobody.
codes.delete("\u00AD");

// Signs those fonts lack, said with ones they have.
const INSTEAD: Record<string, string> = {
  "‐": "-",
  "‑": "-",
  "‒": "\u2013",
  "―": "\u2014",
  "‣": "•",
  "′": "'",
  "″": '"',
  "⁄": "/",
  "←": "<-",
  "→": "->",
  "↔": "<->",
  "⇒": "=>",
  "−": "-",
  "≈": "~",
  "≤": "<=",
  "≥": ">=",
  "■": "•",
  "▪": "•",
  "●": "•",
  "◦": "•",
  "★": "*",
  "☆": "*",
  "☐": "[ ]",
  "☑": "[x]",
  "➕": "+",
  "➖": "-",
  "➗": "÷",
  "🔟": "10",
  "✅": "OK",
  "✓": "OK",
  "✔": "OK",
  "✖": "×",
  "✗": "×",
  "✘": "×",
  "❌": "×",
};
// What a page loses little without: the pictures of an emoji, and what only joins or turns other letters.
const UNSEEN =
  /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\p{Default_Ignorable_Code_Point}\u20E3]$/u;

// Raised and lowered signs and letters, fractions and numbers in circles: written as plain ones, 10⁶ would read 106.
const SMALL = /^[\p{No}\p{Lm}\u2070-\u209F]$/u;

function drawn(letter: string): string | undefined {
  if (codes.has(letter) || letter === "\n") {
    return letter;
  }
  const instead = INSTEAD[letter];
  if (instead !== undefined) {
    return instead;
  }
  if (letter === "\t" || /^\p{Zs}$/u.test(letter)) {
    return " ";
  }
  if (SMALL.test(letter)) {
    return undefined;
  }
  // One sign for several letters, such as a ligature.
  const same = letter.normalize("NFKC").replaceAll("⁄", "/");
  if (same !== letter && lettersOf(same).every((l) => codes.has(l))) {
    return same;
  }
  return UNSEEN.test(letter) ? "" : undefined;
}

// The text with the letters a PDF can write, or undefined when it has one none of these fonts has.
export function drawable(text: string): string | undefined {
  let out = "";
  for (const letter of text.normalize("NFC")) {
    const as = drawn(letter);
    if (as === undefined) {
      return undefined;
    }
    out += as;
  }
  return out;
}

const codeOf = (letter: string): number => codes.get(letter) ?? FIRST_CODE;

export function widthOf(text: string, font: Font, size: number): number {
  let width = 0;
  for (const letter of text) {
    width +=
      font === "code"
        ? CODE_WIDTH
        : (WIDTHS[font][codeOf(letter) - FIRST_CODE] ?? 0);
  }
  return (width * size) / 1000;
}

export const widthsOf = (font: Font): number[] =>
  font === "code"
    ? Array.from({ length: 256 - FIRST_CODE }, () => CODE_WIDTH)
    : WIDTHS[font];

// The text as a PDF takes it with the least to go wrong: two digits per letter.
export const hexOf = (text: string): string =>
  `<${Buffer.from(Array.from(text, codeOf)).toString("hex")}>`;
