// How a call fails (rpc.ts), when a page has to tell. Any other failure is a plain Error with the words to show.

// The server never answered: the change may have been made or not.
export class NoAnswer extends Error {
  override name = 'NoAnswer'
}

// The server refused, and says which refusal it is (RefusalCode in src/shared/administration.ts) beside its words.
export class Refused extends Error {
  override name = 'Refused'
  constructor(message: string, readonly code: string) {
    super(message)
  }
}
