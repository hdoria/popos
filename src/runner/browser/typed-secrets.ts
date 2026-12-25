// What a person typed into a password field while in control, kept in memory
// only so that it never reaches the agent: a site may show it again, in its
// title, its address or its text.
const MASK = "••••";
// Shorter than this, hiding it would eat the rest of the page.
const LEAST = 4;
// The same of one with letters an address writes in three, such as %21.
const LEAST_READ = 3;

// How much of a page's words is taken in, before what was typed is hidden in
// them. Cut there, one may be left in half at the end: `mask` is told so.
export const CUT = { text: 20_000, url: 4000, words: 500 } as const;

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

// The most an address takes to write one letter, even twice over.
const MOST_WRITTEN = 24;
// A + of its own, or as an address writes it.
const PLUS = /\+|2b/iu;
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
      // One for each place a string counts.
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

interface Place {
  from: number;
  to: number;
}

interface Secret {
  // For each of its letters, how much of its beginning ends there again.
  falls: Int32Array;
  words: string;
}

// How much of the beginning of the secret ends in this letter, when `known` of
// it came right before.
function grown(
  { falls, words }: Secret,
  known: number,
  letter: string
): number {
  let length = known;
  while (length > 0 && words[length] !== letter) {
    length = falls[length - 1] ?? 0;
  }
  return words[length] === letter ? length + 1 : 0;
}

function secretOf(words: string): Secret {
  const secret = { falls: new Int32Array(words.length), words };
  for (let at = 1; at < words.length; at += 1) {
    secret.falls[at] = grown(
      secret,
      secret.falls[at - 1] ?? 0,
      words[at] ?? ""
    );
  }
  return secret;
}

// Where the secret is in what was read. Each letter is looked at once, whatever
// the words and the secret: a page can choose both (Knuth, Morris and Pratt).
function placesOf(
  secret: Secret,
  { from, to, words }: Read,
  // Where the words were cut, which may be in the middle of the secret.
  end?: number
): Place[] {
  const places: Place[] = [];
  const add = (place: Place): void => {
    const last = places.at(-1);
    if (last && place.from <= last.to) {
      last.to = place.to;
    } else {
      places.push(place);
    }
  };
  let known = 0;
  for (let at = 0; at <= words.length; at += 1) {
    const start = from[at] ?? end ?? 0;
    // From here on it is the end, or a letter an address writes, maybe in half.
    if (end !== undefined && known > 0 && end - start < MOST_WRITTEN) {
      add({ from: from[at - known] ?? 0, to: end });
    }
    known = grown(secret, known, words[at] ?? "");
    if (known === secret.words.length) {
      add({ from: from[at + 1 - known] ?? 0, to: to[at] ?? 0 });
      known = secret.falls[known - 1] ?? 0;
    }
  }
  return places;
}

// By their words, each as every reading has them.
type Kept = Map<string, { secret: Secret; way: Reading }[]>;

function keep(kept: Kept, secret: string): void {
  const letters = secret.normalize("NFC").replaceAll(/\s+/gu, " ");
  if (letters.length < LEAST) {
    return;
  }
  const known = kept.get(letters);
  // The one seen last goes to the end.
  kept.delete(letters);
  kept.set(
    letters,
    known ??
      READINGS.flatMap((way) => {
        const { words } = read(letters, way);
        // Read as an address, %20%20 would be every space of the page.
        const least = way === AS_WRITTEN ? 1 : LEAST_READ;
        return words.trim().length >= least
          ? [{ secret: secretOf(words), way }]
          : [];
      })
  );
}

interface Typing {
  // In the field they are in.
  run: string;
  // The same with what went into the fields before it, one after the other.
  whole: string;
}

const NOTHING: Typing = { run: "", whole: "" };
// They double each time. From here on nothing more is to be typed until `done`,
// or one of them would have to be left out: see `full`.
const MOST_WAYS = 64;
// A page writes as many as it wants, and each is looked for in all the agent is
// told. Only the last ones are, and what a person typed is never left out.
const MOST_WRITTEN_BY_PAGE = 100;

export class TypedSecrets {
  readonly #typed: Kept = new Map();
  readonly #byPage: Kept = new Map();
  #others: readonly string[] = [];
  // What is being typed now. More than one when Chrome didn't say whether
  // something of it got there: each is hidden.
  #ways: Typing[] = [NOTHING];
  #shown = "";

  // Nobody could say any more what was typed.
  get full(): boolean {
    return this.#ways.length >= MOST_WAYS;
  }

  // unsure: it may not have got there.
  typed(words: string, unsure = false): void {
    this.#each((so) => so + words, unsure);
  }

  erased(unsure = false): void {
    this.#each((so) => so.replace(/.$/su, ""), unsure);
  }

  // What the field holds, once it tells.
  shows(value: string): void {
    this.#shown = value;
  }

  // What other password fields of the page hold now, whoever wrote it there.
  // What is gone from them is kept, but for a beginning of what is being typed:
  // a page may copy it there, and each one would hide other words.
  others(values: readonly string[]): void {
    this.#keepOthers(
      this.#others.filter((old) => !values.includes(old) && !this.#begins(old))
    );
    this.#others = values;
  }

  // The page went on to another field by itself. That may be another password,
  // or the next digit of the same code: each is hidden, and all so far too.
  moved(): void {
    keep(this.#typed, this.#shown.trim());
    for (const { run, whole } of this.#ways) {
      keep(this.#typed, run.trim());
      keep(this.#typed, whole.trim());
    }
    this.#ways = this.#ways.map(({ whole }) => ({ run: "", whole }));
    this.#shown = "";
  }

  // They went on to something else.
  done(): void {
    this.moved();
    this.#keepOthers(this.#others);
    this.#others = [];
    this.#ways = [NOTHING];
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

  // With the letter just erased too, which the page had copied before.
  #begins(value: string): boolean {
    const before = value.replace(/.$/su, "");
    return this.#ways.some(
      ({ run, whole }) =>
        before !== "" && (run.startsWith(before) || whole.startsWith(before))
    );
  }

  #keepOthers(values: readonly string[]): void {
    for (const value of values) {
      keep(this.#byPage, value.trim());
    }
    for (const value of this.#byPage.keys()) {
      if (this.#byPage.size <= MOST_WRITTEN_BY_PAGE) {
        break;
      }
      this.#byPage.delete(value);
    }
  }

  #each(change: (so: string) => string, unsure: boolean): void {
    const changed = this.#ways.map(({ run, whole }) => ({
      run: change(run),
      whole: change(whole),
    }));
    this.#ways = unsure ? [...this.#ways, ...changed] : changed;
  }

  // Where they are, in order, with those that touch together as one.
  #found(words: string, cut: boolean): Place[] {
    const places: Place[] = [];
    // With no % and no + in them, every reading is the first.
    const pages = new Map<string, Read>();
    const readAs = ({ address, spaces }: Reading): Read => {
      const way: Reading = {
        address: words.includes("%") ? address : "no",
        spaces: spaces && PLUS.test(words),
      };
      const key = `${way.address} ${way.spaces}`;
      const page = pages.get(key) ?? read(words, way);
      pages.set(key, page);
      return page;
    };
    const kept = [...this.#typed.values(), ...this.#byPage.values()].flat();
    for (const { secret, way } of kept) {
      places.push(
        ...placesOf(secret, readAs(way), cut ? words.length : undefined)
      );
    }
    const joined: Place[] = [];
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
