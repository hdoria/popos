const INVISIBLE =
  /\u034F|[\u17B4\u17B5]|[\u180B-\u180F]|[\uFE00-\uFE0F]|[\p{Cf}\p{Cc}\u115F\u1160\u2800\u3164\uFFA0]/gu;

/**
 * A name, a person's or an agent's, as the server keeps it (src/shared/names.ts): what it has may not be what was typed.
 * (Names.swift)
 */
export const asServerKeeps = (name: string): string =>
  name
    .normalize("NFKC")
    .replace(INVISIBLE, "")
    .replace(/\s+/gu, " ")
    .trim();
