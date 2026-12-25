# The team wiki on PostgreSQL

On an installation whose data lives in PostgreSQL, the wiki is one set of linked pages that the whole team shares. Everyone signed in to the installation reads and writes the same pages. `PostgresWiki` in `src/core/postgres/wiki.ts` holds the rules. The checks that need no database are in `src/core/postgres/wiki-rules.ts`. `serveWiki` in `src/server/postgres-wiki.ts` registers the methods on the chat's pages. The contract is the SQLite one: `WikiPage`, `WikiPageInfo`, `WikiHit` and `WikiVersion` in `src/shared/types.ts`, and the methods in `src/shared/rpc.ts`. The tables are `wiki_pages` and `wiki_versions` (migration `0022_team_wiki.sql`), described for Drizzle in `src/core/postgres/wiki-schema.ts`.

## What it covers

| Method | What it does on PostgreSQL |
| --- | --- |
| `wiki()` | The pages, kinds, links, last 30 log entries, last 12 changes and counts of proposals, open findings and sources. |
| `wikiPage({ title })` | One page, found by any spelling of its title, or `null`. |
| `wikiSearch({ q })` | Up to 20 pages that contain the words, with a snippet of each. |
| `wikiSave({ title, body, kind?, expectedHash?, rename? })` | Creates or changes a page, and can rename it. |
| `wikiRemove({ title, expectedHash? })` | Deletes a page. Its history stays. |
| `wikiHistory({ title })` | The last 100 versions of a page, newest first, including renames and deletion. |
| `wikiRestore({ id, expectedHash? })` | Puts an earlier version's text back as a new edit. |

See [sources](postgres-wiki-sources.md), [change proposals](postgres-wiki-changes.md) and [review](postgres-wiki-review.md) for migrations 0030 through 0033 and 0050. A manager can enable [wiki reading](postgres-agents.md#reading-the-wiki-and-documents) for an agent. Agents with this permission can read pages, including approved edits based on a document. They can also [propose a page](postgres-agents.md#a-page-of-the-wiki), new or changed, which is saved only when the person who asked approves it. The permission grants no access to source files. Anyone on the team can import the text of a public HTTP or HTTPS page as a source. The server leaves held pages, directory selection, Obsidian import and Git out of its method list.

## An edit suggested from a source

An owner or administrator requests one proposal at a time. The user confirms the request in the source view. Saving a note, file, web page, message or document as a source makes no model call. The local review of links and page histories also runs without a model.

`wikiIngestAgain` sends up to 12,000 characters of the selected text and 4,000 characters of the team's writing instructions to the configured AI service. It sends no original bytes, page content or other sources. The model has no tools. The server chooses the page from the source title, proposes creating the page or appending Markdown to an existing one and adds a source reference. It rejects an empty, incomplete or oversized response. The proposal waits for a person to approve it.

The call starts under the same administration and wiki locks as an edit. The server releases the transaction while waiting. It checks the administrator's role, source, instructions and page hash again before saving the proposal. A change can therefore stop an edit even after the provider charges for the call. A source can have only one outstanding request in this server. Up to two requests can run across the installation. The server does not automatically retry them.

After a conflict, `wikiRedoChange` asks for a new suggestion from the same source against the current page. The server retires the old proposal only when the new one commits. A failed request leaves the old conflict intact.

## Who reads and writes it

- The wiki is shared with the whole team, including future members. A person can save a note, upload a file, copy a message from an open channel everyone can read or publish an eligible team document. Sources survive later access changes. Only an approved proposal changes a page on behalf of the curator.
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

The wiki screen checks the methods in the opening before showing the sources, schema, review and approval controls. Members can see findings. Only owners and administrators run a review, dismiss a finding, generate suggestions and decide proposals.

## Differences from SQLite

- Pages are rows in PostgreSQL, not Markdown files in a folder. Nothing outside the app changes them, and there is no `esquema.md`, `índice.md` or `registro.md`. The log comes from the history.
- The team requests each suggestion explicitly. A proposal changes pages only when an owner or administrator approves it.
- History is kept per installation in the database. On SQLite, members see history only from the moment the installation gained its second person. On PostgreSQL there is no such moment: everyone sees every version.
- Search folds accents and matches inside words. SQLite uses FTS5 prefix matching and ranks with BM25.
- `meta` keeps the kept keys and the dates. SQLite keeps the whole frontmatter of the file as it was written.
- 5,000 pages per installation. SQLite has no limit.

## Locales

The English and Portuguese catalogs include the server refusals in `core.postgresWiki.*` and the consent and review text in `ui.wiki.*`.

## Tests

`test/postgres-wiki-rules.test.ts` runs in the normal suite with no database: titles and keys, links, frontmatter, the hash, folding and search words, snippets, and refusals at the door.

`test/postgres-wiki-ui.test.tsx` runs in the normal suite: the screen on PostgreSQL asks only for the methods it lists and hides the rest, and on SQLite it keeps them.

`test/postgres-wiki.test.ts` runs against real PostgreSQL servers in Docker, so it runs only with `POSTGRES_PROOF=1`:

```sh
POSTGRES_PROOF=1 npx vitest run test/postgres-wiki.test.ts
```

It covers access for each kind of person, links and search, conflicts, renames, deletion and restoring, frontmatter, removed people, writes at the same moment, events after the commit, isolation between installations and the page limit. `test/postgres-drizzle-schema.test.ts` compares the two tables with the migrated database once `src/core/postgres/schema.ts` exports them.
