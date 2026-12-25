// What a person typed into a password field while in control, kept in memory
// only so that it never reaches the agent: a site may show it again, in its
// title, its address or its text.
const MASK = "••••";
// Shorter than this, hiding it would eat the rest of the page.
const LEAST = 4;

// How much of a page's words is taken in, before what was typed is hidden in
// them. Cut there, one may be left in half at the end: `mask` is told so.
export const CUT = { text: 20_000, url: 4000, words: 1000 } as const;

// Every way to read the same words: whether %21 is a letter, and %2521 too, and
// whether + is a space. One alone would miss a word that has a % or a + of its
// own.
interface Reading {
  address: "again" | "no" | "once";
  spaces: boolean;
}

const AS_WRITTEN: Reading = { address: "no", spaces: false };
const READINGS: readonly Reading[] = [
  AS_WRITTEN,
  { address: "no", spaces: true },
  { address: "once", spaces: false },
  { address: "once", spaces: true },
  { address: "again", spaces: false },
  { address: "again", spaces: true },
];

// What was read, and for each letter where it was written: from, and up to.
interface Read {
  from: number[];
  to: number[];
  words: string;
}

const HEX = /^[\da-f]{2}$/iu;
const SPACE = /^\s$/u;
// How older pages write the letters with an accent, in one byte.
const OLDER = new TextDecoder("windows-1252");

// The byte an address writes as %21. One address inside another writes it
// again: %2521.
function byteAt(
  words: string,
  from: number,
  again: boolean
): { byte: number; to: number } | undefined {
  if (words[from] !== "%") {
    return undefined;
  }
  let at = from + 1;
  const most = again ? words.length : at;
  while (
    at < most &&
    words.startsWith("25", at) &&
    HEX.test(words.slice(at + 2, at + 4))
  ) {
    at += 2;
  }
  const pair = words.slice(at, at + 2);
  return HEX.test(pair)
    ? { byte: Number.parseInt(pair, 16), to: at + 2 }
    : undefined;
}

// How many bytes a letter that starts with this one takes.
const lengthOf = (first: number): number => {
  if (first >= 0xf0) {
    return 4;
  }
  if (first >= 0xe0) {
    return 3;
  }
  return first >= 0xc0 ? 2 : 1;
};

// The letter an address writes from here, if it does.
function writtenAt(
  words: string,
  from: number,
  again: boolean
): { letter: string; to: number } | undefined {
  const first = byteAt(words, from, again);
  if (!first) {
    return undefined;
  }
  const bytes = [first.byte];
  let { to } = first;
  while (bytes.length < lengthOf(first.byte)) {
    const next = byteAt(words, to, again);
    if (!next) {
      break;
    }
    bytes.push(next.byte);
    ({ to } = next);
  }
  const letter = Buffer.from(bytes).toString("utf-8");
  return bytes.length === lengthOf(first.byte) && !letter.includes("\uFFFD")
    ? { letter, to }
    : { letter: OLDER.decode(Uint8Array.of(first.byte)), to: first.to };
}

// Without capitals or accents. Up and down again, some letters become others:
// ß is ss.
const plain = (letter: string): string =>
  letter < "\u0080"
    ? letter.toLowerCase()
    : letter
        .normalize("NFD")
        .replaceAll(/\p{M}/gu, "")
        .toUpperCase()
        .toLowerCase();

function read(words: string, { address, spaces }: Reading): Read {
  const from: number[] = [];
  const to: number[] = [];
  const letters: string[] = [];
  let at = 0;
  while (at < words.length) {
    const point = String.fromCodePoint(words.codePointAt(at) ?? 0);
    const written =
      address === "no" ? undefined : writtenAt(words, at, address === "again");
    const { letter, to: next } = written ?? {
      letter: point,
      to: at + point.length,
    };
    const space = SPACE.test(letter) || (spaces && letter === "+");
    const shown = space ? " " : plain(letter);
    if (to.length > 0 && (shown === "" || (space && letters.at(-1) === " "))) {
      // An accent goes with its letter, and many spaces are shown as one.
      to[to.length - 1] = next;
    } else {
      // One for each place `indexOf` counts.
      for (const unit of shown.split("")) {
        letters.push(unit);
        from.push(at);
        to.push(next);
      }
    }
    at = next;
  }
  return { from, to, words: letters.join("") };
}

// How much of the end of `words` is the beginning of the secret.
function begun(words: string, secret: string): number {
  let most = Math.min(words.length, secret.length);
  while (most > 0 && !words.endsWith(secret.slice(0, most))) {
    most -= 1;
  }
  return most;
}

export class TypedSecrets {
  // As each reading has them.
  readonly #kept = new Map(READINGS.map((way) => [way, new Set<string>()]));
  // What is being typed now, and what the field shows of it.
  #run = "";
  #shown = "";

  typed(words: string): void {
    this.#run += words;
  }

  erased(): void {
    this.#run = this.#run.replace(/.$/su, "");
  }

  shows(value: string): void {
    this.#shown = value;
  }

  // They went on to something else.
  done(): void {
    for (const secret of [this.#run.trim(), this.#shown.trim()]) {
      if (secret.length >= LEAST) {
        for (const [way, kept] of this.#kept) {
          const { words } = read(secret, way);
          // Read so, %20%20 would be every space of the page.
          if (words.trim().length >= (way === AS_WRITTEN ? 1 : LEAST)) {
            kept.add(words);
          }
        }
      }
    }
    this.#run = "";
    this.#shown = "";
  }

  // Looked for letter by letter, and never by a pattern: a page chooses the
  // words, and could choose some that take a pattern forever.
  mask(words: string, cut = false): string {
    let masked = "";
    let at = 0;
    for (const { from, to } of this.#found(words, cut)) {
      masked += words.slice(at, from) + MASK;
      at = to;
    }
    return masked + words.slice(at);
  }

  // Where they are, in order, with those that touch together as one.
  #found(words: string, cut: boolean): { from: number; to: number }[] {
    const places: { from: number; to: number }[] = [];
    // With no % and no + in them, every reading is the first.
    const pages = new Map<string, Read>();
    const readAs = ({ address, spaces }: Reading): Read => {
      const way: Reading = {
        address: words.includes("%") ? address : "no",
        spaces: spaces && words.includes("+"),
      };
      const key = `${way.address} ${way.spaces}`;
      const page = pages.get(key) ?? read(words, way);
      pages.set(key, page);
      return page;
    };
    for (const [way, kept] of this.#kept) {
      if (kept.size > 0) {
        const page = readAs(way);
        const add = (at: number, length: number): void => {
          places.push({
            from: page.from[at] ?? 0,
            to: page.to[at + length - 1] ?? words.length,
          });
        };
        for (const secret of kept) {
          let at = page.words.indexOf(secret);
          while (at !== -1) {
            add(at, secret.length);
            at = page.words.indexOf(secret, at + 1);
          }
          const half = cut ? begun(page.words, secret) : 0;
          if (half > 0) {
            add(page.words.length - half, half);
          }
        }
      }
    }
    const joined: { from: number; to: number }[] = [];
    for (const place of places.toSorted((a, b) => a.from - b.from)) {
      const last = joined.at(-1);
      if (last && place.from <= last.to) {
        last.to = Math.max(last.to, place.to);
      } else {
        joined.push(place);
      }
    }
    return joined;
  }
}
