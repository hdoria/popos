// A call the chat on PostgreSQL turned down, in words the page may show: no access, no such conversation, a
// method or a param it doesn't take. Anything else that rejects (the database, the revocation registry) is a
// failure, and only the server's log says what it was: its words can name tables, hosts or files.
export class Refusal extends Error {
  override name = 'Refusal'
  // `code`: which of an administration's refusals it is, for a page that explains one of them.
  constructor(message: string, readonly code?: string) {
    super(message)
  }
}
