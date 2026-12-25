// What a person typed into a password field while in control, kept in memory
// only so that it never reaches the agent: a site may show it again, in its
// title, its address or its text.
const MASK = "••••";
// Shorter than this, hiding it would eat the rest of the page.
const LEAST = 4;

const escaped = (words: string): string =>
  words.replaceAll(/[\\^$.*+?()[\]{}|/]/gu, String.raw`\$&`);

// A letter as it is, or as an address writes it. Each browser, form and script
// chooses which ones it writes that way, and one address inside another writes
// them again: %21, then %2521.
const written = (letter: string): string => {
  const bytes = [...Buffer.from(letter)]
    .map((byte) => `%(?:25)*${byte.toString(16).padStart(2, "0")}`)
    .join("");
  return `(?:${escaped(letter)}|${bytes})`;
};

const patternOf = (secret: string): string =>
  secret
    .split(/\s+/u)
    .map((word) => Array.from(word, written).join(""))
    // A page shows many spaces as one.
    .join(String.raw`(?:\s|\+|%(?:25)*20)+`);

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
        this.#kept.add(secret.trim());
      }
    }
    this.#run = "";
    this.#shown = "";
  }

  mask(words: string): string {
    if (this.#kept.size === 0) {
      return words;
    }
    const longestFirst = [...this.#kept].toSorted(
      (a, b) => b.length - a.length
    );
    // A page may change capitals: a site's name has none.
    const any = new RegExp(longestFirst.map(patternOf).join("|"), "giu");
    return words.replaceAll(any, MASK);
  }
}
