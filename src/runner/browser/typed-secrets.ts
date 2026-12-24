// What a person typed into a password field while in control, kept in memory
// only so that it never reaches the agent: a site may show it again, in its
// title, its address or its text.
const MASK = "••••";
// Shorter than this, hiding it would eat the rest of the page.
const LEAST = 4;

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
    const forms = [...this.#kept].flatMap((secret) => {
      const address = encodeURIComponent(secret);
      return [secret, address, address.replaceAll("%20", "+")];
    });
    let masked = words;
    for (const form of forms.toSorted((a, b) => b.length - a.length)) {
      masked = masked.replaceAll(form, MASK);
    }
    return masked;
  }
}
