// How a name is kept, a person's or an agent's: the server applies it, and a
// page that shows what will come of a name applies the same.

// Format characters (zero width, soft hyphen, bidi controls), controls, variation selectors, the
// combining grapheme joiner, and the blank letters some scripts have.
const INVISIBLE =
  /\u034F|[\u17B4\u17B5]|[\u180B-\u180F]|[\uFE00-\uFE0F]|[\p{Cf}\p{Cc}\u115F\u1160\u2800\u3164\uFFA0]|\uDB40[\uDD00-\uDDEF]/gu;

// The same letters written one way, less what can't be seen; spacing as typed.
export const stripInvisible = (n: string): string =>
  n.normalize("NFKC").replaceAll(INVISIBLE, "");

// The same letters written one way, nothing invisible, single spaces. Empty
// when nothing visible is left.
export const cleanName = (n: string): string =>
  stripInvisible(n).replaceAll(/\s+/gu, " ").trim();
