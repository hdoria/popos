export type RefusalCode =
  // Not an address a browser opens.
  | "address"
  // It asks for the other one in control: the agent or the person.
  | "control"
  // Chrome ended.
  | "closed"
  | "failed"
  // The element is no longer on the page.
  | "gone"
  | "key"
  // The list has no such option.
  | "option"
  // The address is not on the list of sites.
  | "site"
  // The page doesn't answer. Another address can still be opened.
  | "stuck"
  // Control changed hands since this was asked.
  | "turn"
  // Something the page would send waits for a person's answer.
  | "waiting";

// Why the browser didn't do it. It carries a code and never the page's words.
export class RefusalError extends Error {
  readonly code: RefusalCode;

  constructor(code: RefusalCode) {
    super(`The browser refused: ${code}`);
    this.name = "RefusalError";
    this.code = code;
  }
}
