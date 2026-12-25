// What a person typed into a password field while in control, kept in memory
// only so that it never reaches the agent: a site may show it again, in its
// title, its address or its text.
const MASK = "••••";
// Shorter than this, hiding it would eat the rest of the page.
const LEAST = 4;

// A letter as it is read, and where it was written: from, and up to.
interface Letter {
  from: number;
  read: string;
  to: number;
}

const HEX = /^[\da-f]{2}$/iu;

// The byte an address writes as %21. One address inside another writes it
// again: %2521.
function byteAt(
  words: string,
  from: number
): { byte: number; to: number } | undefined {
  if (words[from] !== "%") {
    return undefined;
  }
  let at = from + 1;
  while (words.startsWith("25", at) && HEX.test(words.slice(at + 2, at + 4))) {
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

// The letter an address writes from here, if it does. An older page writes the
// ones with an accent in one byte.
function writtenAt(words: string, from: number): Letter | undefined {
  const first = byteAt(words, from);
  if (!first) {
    return undefined;
  }
  const bytes = [first.byte];
  let { to } = first;
  while (bytes.length < lengthOf(first.byte)) {
    const next = byteAt(words, to);
    if (!next) {
      break;
    }
    bytes.push(next.byte);
    ({ to } = next);
  }
  const whole = Buffer.from(bytes).toString("utf-8");
  return bytes.length === lengthOf(first.byte) && !whole.includes("\uFFFD")
    ? { from, read: whole, to }
    : { from, read: String.fromCodePoint(first.byte), to: first.to };
}

// The same words however a page or an address writes them: capitals, accents
// and spaces told apart no more. Each letter keeps its place in what was given.
function lettersOf(words: string, plus: string): Letter[] {
  const letters: Letter[] = [];
  let at = 0;
  while (at < words.length) {
    const plain = words[at] === "+" ? plus : (words[at] ?? "");
    const letter = writtenAt(words, at) ?? {
      from: at,
      read: plain,
      to: at + 1,
    };
    at = letter.to;
    const last = letters.at(-1);
    if (/^\s$/u.test(letter.read)) {
      // Many spaces are shown as one.
      if (last?.read === " ") {
        last.to = letter.to;
      } else {
        letters.push({ ...letter, read: " " });
      }
    } else {
      for (const read of letter.read.normalize("NFD").toLowerCase()) {
        // One for each place `indexOf` counts.
        letters.push(
          ...Array.from({ length: read.length }, (_, n) => ({
            ...letter,
            read: read.charAt(n),
          }))
        );
      }
    }
  }
  return letters;
}

const readOf = (letters: readonly Letter[]): string =>
  letters.map(({ read }) => read).join("");

export class TypedSecrets {
  readonly #kept = new Set<string>();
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
    for (const secret of [this.#run, this.#shown]) {
      if (secret.trim().length >= LEAST) {
        this.#kept.add(readOf(lettersOf(secret.trim(), "+")));
      }
    }
    this.#run = "";
    this.#shown = "";
  }

  // Looked for letter by letter, and never by a pattern: a page chooses the
  // words, and could choose some that take a pattern forever.
  mask(words: string): string {
    const hidden = this.#kept.size === 0 ? [] : this.#found(words);
    let masked = "";
    let at = 0;
    for (const { from, to } of hidden) {
      masked += words.slice(at, from) + MASK;
      at = to;
    }
    return masked + words.slice(at);
  }

  // Where they are, in order, with those that touch together as one.
  #found(words: string): { from: number; to: number }[] {
    const places: { from: number; to: number }[] = [];
    // In an address, + is a space or itself.
    for (const plus of ["+", " "]) {
      const letters = lettersOf(words, plus);
      const read = readOf(letters);
      for (const secret of this.#kept) {
        let at = read.indexOf(secret);
        while (at !== -1) {
          places.push({
            from: letters[at]?.from ?? 0,
            to: letters[at + secret.length - 1]?.to ?? words.length,
          });
          at = read.indexOf(secret, at + 1);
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
