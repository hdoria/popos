# The team wiki on PostgreSQL

On an installation whose data lives in PostgreSQL, the wiki is one set of linked pages that the whole team shares. Everyone signed in to the installation reads and writes the same pages. `PostgresWiki` in `src/core/postgres/wiki.ts` holds the rules. The checks that need no database are in `src/core/postgres/wiki-rules.ts`. `serveWiki` in `src/server/postgres-wiki.ts` registers the methods on the chat's pages. The contract is the SQLite one: `WikiPage`, `WikiPageInfo`, `WikiHit` and `WikiVersion` in `src/shared/types.ts`, and the methods in `src/shared/rpc.ts`. The tables are `wiki_pages` and `wiki_versions` (migration `0022_team_wiki.sql`), described for Drizzle in `src/core/postgres/wiki-schema.ts`.

## What it covers

| Method | What it does on PostgreSQL |
| --- | --- |
| `wiki()` | The pages, their kinds, the map of links, the last 30 lines of the log and the last 12 changes. `dir` is empty. `pending`, `findings` and `sources` are `0`. |
| `wikiPage({ title })` | One page, found by any spelling of its title, or `null`. |
| `wikiSearch({ q })` | Up to 20 pages that contain the words, with a snippet of each. |
| `wikiSave({ title, body, kind?, expectedHash?, rename? })` | Creates or changes a page, and can rename it. |
| `wikiRemove({ title, expectedHash? })` | Deletes a page. Its history stays. |
| `wikiHistory({ title })` | The last 100 versions of a page, newest first, including renames and deletion. |
| `wikiRestore({ id, expectedHash? })` | Puts an earlier version's text back as a new edit. |

The server does not register the other wiki methods. The opening's `postgres.methods` leaves them out, so the screen does not offer them (`serves` in `src/renderer/src/served.ts`). These are the curator and its changes, sources (files, links, notes, kept messages, documents sent to the wiki), the review, the schema, the folder, Obsidian import, git, and pages held for one person. A manager can enable [wiki reading](postgres-agents.md#reading-the-wiki-and-documents) for an agent. Migration `0027_agent_wiki.sql` starts all agents with wiki access off. An enabled agent may search and read the team wiki. It cannot edit it.

## Who reads and writes it

- The wiki is explicitly shared with the team. Only a person's own save, deletion or restoration writes to it. No conversation, document, file, link, model or other app adds to it. No page holds anything that only some people may read.
- Every present person reads and writes every page: the owner, admins, members, and members who see only some agents and channels (`access.mode: 'picked'`). This matches SQLite, where such a member reads every page that a person wrote by hand.
- The server reads the caller again from the database in the same transaction, using the id that its sign-in found. A removed person gets "You may not do that." for every method from the commit of their removal on. The pages and versions they wrote stay, under their id.
- Each installation is its own database and its own wiki.

## Pages

- **Title**: in one Unicode form (NFC), with no invisible characters and single spaces. An empty title gets "The page needs a title.". The limit is 120 characters and 200 bytes. A longer title gets "Title too long: use up to 120 characters.".
- **Key**: the title with `\ / : * ? " < > |` and control characters made `-`, leading dots removed, in lower case. Two spellings of one title (`Marcos Lima`, ` marcos  LIMA `, NFD) are one page. `A/b` and `A-b` are also one page. Every lookup, link and version uses the key.
- **Kind**: the one sent (at most 60 characters). Otherwise, the `tipo`, `type` or `kind` of a frontmatter block at the top of the body. Otherwise, the page keeps the kind it had. A new page gets "Other".
- **Body**: line ends become `\n`, trailing blank lines go, and the body ends in one newline. The limit is 1,000,000 characters. A frontmatter block at the top of the body (`key: value` lines, and `- item` lines under one key) is removed from the text. Its kind is used as described above. Its other keys are kept in `meta`, up to 30 keys, and the page's own keys win. Dates in the block are ignored. A paragraph between two rules stays text.
- **Meta**: the kept keys, then the kind and the creation and update dates. The keys follow the installation's language: `tipo`, `criada` and `atualizada` in Portuguese, `type`, `created` and `updated` in English.
- **Links**: `[[Page]]`, `[[Page|shown]]`, `[[Page#section]]` and `[[Folder/Page.md]]` outside code. `![[picture.png]]` and `[[fontes/…]]` are not page links. `missing` lists links that have no page. `backlinks` lists pages that link here.
- **Limit**: 5,000 pages per installation. A new page past the limit gets `core.postgresWiki.tooManyPages`. Existing pages can still change.
- `file` is empty: pages are rows, not files.

## Saving, conflicts and renames

`expectedHash` is the `hash` of the copy that the change was made on. The hash covers the title, kind, kept keys and body. The editor sends it on changes, deletions and restores to protect against a stale copy.

- If the page changed since that copy, the save gets "This page changed since it was opened. Reload it and make the change again.". The page does not change.
- If the page was deleted since that copy, the save gets the same refusal.
- The editor sends an empty `expectedHash` when creating a page. It means "a copy of no page". If a page already has this title, the editor shows an error and keeps the original.
- Without `expectedHash`, the save writes over the page, as on SQLite. A save in another spelling of a page's title gets `There's already a page called "<title>".` and does not overwrite it.
- `rename` names the page to change. Its key, its history and later log lines move to the new title. A rename to a title that another page uses gets `There's already a page called "<title>".`.
- A save that changes nothing (same title, kind, kept keys and body) writes no version and tells no page.

## History and restoring

- Each create, edit and delete is a row in `wiki_versions`, with the person, the time, the title and kind at that moment, and the body before and after. A rename is an edit with `renamed_from`. All versions are kept.
- `wikiHistory` returns the last 100 versions under the page's key. The versions of a deleted page stay under its key. A new page with the same title shows them too, as on SQLite.
- `wikiRestore` takes a version's `after` text, or the `before` text for a deletion. If the page exists, the text goes back on it as an edit with the reason "restored an earlier version". If the page was deleted, it comes back under its last title and the kind of that version. If the text is the same as the page's, nothing changes. A version id that does not exist gets "That version no longer exists.". A version with no text gets "There is no text to restore in that version.".

## Search

`wikiSearch({ q })` splits `q` into words of two or more letters or digits, up to 12. Case and accents do not matter: `orcamento` finds `Orçamento`. Words are matched literally inside the title and body: `%` and `_` are not patterns. Pages that contain every word come first. If no page contains them all, pages with any of the words are returned. Pages with the words in their title rank first, then the most recently updated. Each hit has about 200 characters around the first word found, with each word marked `**so**`, as one line.

## Pages and concurrency

- After a change commits, every open page gets a `wiki` event and reads again. A refusal, or a call that changed nothing (the same text, deleting a page that does not exist), tells no page.
- Writes take turns under one advisory lock for the wiki, after the shared administration lock. Two creations of one title at the same moment make one page. Two saves on the same copy keep one and refuse the other. Saves without a copy each apply in turn, and each one is in the history. The primary key on `key` holds the same in the database.
- Reads use a read-only, repeatable-read transaction.

## The page

The wiki screen in `src/renderer/src/components/Wiki.tsx` offers on PostgreSQL only what the server answers: the map, writing and editing a page, its kind, search, history, restoring and deleting. It hides the settings, the sources and the drop zone for files, the curator's changes, the review, the Obsidian import and the cited sources of a page. In the chat, "Save to wiki" and the curator's chips do not appear.

## Differences from SQLite

- Pages are rows in PostgreSQL, not Markdown files in a folder. Nothing outside the app changes them, and there is no `esquema.md`, `índice.md` or `registro.md`. The log comes from the history.
- No curator, sources, review, held pages, import or git.
- History is kept per installation in the database. On SQLite, members see history only from the moment the installation gained its second person. On PostgreSQL there is no such moment: everyone sees every version.
- Search folds accents and matches inside words. SQLite uses FTS5 prefix matching and ranks with BM25.
- `meta` keeps the kept keys and the dates. SQLite keeps the whole frontmatter of the file as it was written.
- 5,000 pages per installation. SQLite has no limit.

## Locales

One new message: `core.postgresWiki.tooManyPages`, "The wiki holds up to {max} pages." (Portuguese: "O wiki guarda até {max} páginas."). Every other message is an existing `core.wiki.*`, `core.postgresTasks.*` or `shared.rpcShapes.*` message.

## Tests

`test/postgres-wiki-rules.test.ts` runs in the normal suite with no database: titles and keys, links, frontmatter, the hash, folding and search words, snippets, and refusals at the door.

`test/postgres-wiki-ui.test.tsx` runs in the normal suite: the screen on PostgreSQL asks only for the methods it lists and hides the rest, and on SQLite it keeps them.

`test/postgres-wiki.test.ts` runs against real PostgreSQL servers in Docker, so it runs only with `POSTGRES_PROOF=1`:

```sh
POSTGRES_PROOF=1 npx vitest run test/postgres-wiki.test.ts
```

It covers access for each kind of person, links and search, conflicts, renames, deletion and restoring, frontmatter, removed people, writes at the same moment, events after the commit, isolation between installations and the page limit. `test/postgres-drizzle-schema.test.ts` compares the two tables with the migrated database once `src/core/postgres/schema.ts` exports them.
