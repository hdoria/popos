// Who is writing, on PostgreSQL (docs/postgres-typing.md). A page says it again this often while its person writes, and
// whoever is told shows it a little longer than that: it goes away by itself, with nobody saying that they stopped.
// `nextMs`: their message went, and took the line with it, so the next one is said sooner. `gapMs`: what the server
// lets by in one place, under the least a page waits, for what a slow network brings closer together.
export const TYPING = {
  everyMs: 4000,
  gapMs: 1500,
  nextMs: 2000,
  shownMs: 7000,
} as const;
