# Documentos on PostgreSQL

On an installation whose data lives in PostgreSQL, each signed-in person keeps their own files in Documentos: a personal folder, the folders they make inside it, and the files in those folders. `PostgresDocuments` in `src/core/postgres/documents.ts` holds the rules, with the checks that need no database in `src/core/postgres/documents-rules.ts`. `serveDocuments` in `src/server/postgres-documents.ts` registers the methods on the chat's pages, and `serveDocument` there serves the files. The contract is the SQLite one: `DocsTree`, `Doc` and `DocFolder` in `src/shared/docs.ts`, and the methods in `src/shared/rpc.ts`. The tables are `document_folders`, `documents` and `document_events` (migration `0018_documents.sql`), described for Drizzle in `src/core/postgres/documents-schema.ts`.

## What it covers

| Method | What it does on PostgreSQL |
| --- | --- |
| `docs()` | The caller's folders and files, the trashed ones included. Makes their personal folder the first time they look. |
| `docFolderSave` | Makes a folder inside one of the caller's folders, or renames, describes or moves one of theirs. |
| `docFolderRemove` | Removes one of the caller's folders when nothing is left in it. |
| `docAdd` | Keeps a file in one of the caller's folders. |
| `docRename`, `docMove` | Renames a file, or moves it to another of the caller's folders. |
| `docTrash`, `docRestore`, `docPurge` | Sends a file to the trash, brings it back, or deletes it for good. |
| `docText` | The file's text, for the viewer. |
| `docHistory` | The file's one version and what happened to it. |
| `docSearch` | Finds the caller's files by name and text. |

The other Documentos methods are not registered, so the opening's `postgres.methods` leaves them out and the page does not offer them (`serves` in `src/renderer/src/served.ts`): team folders and who sees them, approval, Chegada and its cataloguer, questions to the documents, dates and reminders, the wiki, older versions and keeping a file from the chat.

## Whose files they are

- Folders and files belong to their person alone. Every read and write names the caller as the owner. The owner of the installation and the admins read and change only their own, like everyone else.
- The database holds this too: a folder's parent and a file's folder are always the same person's (composite foreign keys on `owner`).
- The server reads the caller again from the database by the id its sign-in found, in the same transaction. A person who was removed is refused with "You may not do that." from the commit of their removal on. Their files stay in the database and no one can read them.
- A file id that is not one of the caller's gets "That document doesn't exist, or you don't have access to it.". A folder id gets "That folder doesn't exist, or you don't have access to it.". The answer is the same for an id that never existed, one that was purged, one that belongs to someone else and one from another installation.
- Each installation is its own database.

## Folders

- Each person has one personal folder, with no parent. It is made by the first `docs()` call. Two first calls at the same moment still make one. Its name and description come from the installation's language when it is made ("Only mine").
- The top of Documentos holds only personal folders. A folder with `parentId: null` gets "This isn't available on this server yet.".
- A folder is always private to its person: `privateTo` is the owner, `access` is `null` and `needsApproval` is `false`. Sending an `access` other than `null`, or `needsApproval: true`, gets "A personal folder cannot be shared.".
- A folder's name is cleaned like a file's (below), without an extension. An empty name gets "Give the folder a name.". A name already used beside it, case aside, gets the next free one: `Contratos (2)`.
- The personal folder keeps its name and its place. Only its description (`rule`, up to 5,000 characters) changes.
- A folder can move under another of the caller's folders, but not inside itself ("A folder can't go inside itself.").
- `docFolderRemove` removes only a folder with no folders and no files in it. Files still in the trash get "This folder still has files in the trash.". The personal folder stays.

## Files

- **Name**: written one way (NFC), with no path separators, no control characters and none of `\ / : * ? " < > |`, single spaces, no leading or trailing dots or spaces, at most 120 characters. The extension is letters and digits after the last dot, kept apart so a long name never cuts it. A name is never a path: `../../etc/passwd` becomes `-..-etc-passwd`. A name already used in the folder, case aside, gets the next free one: `nota (2).txt`.
- **Kind**: from the extension (`docKind` in `src/shared/docs.ts`), and it must agree with the bytes. A picture must start like a PNG, JPEG, GIF or WebP, a PDF like a PDF, a Word or Excel file like a zip. Text, Markdown, CSV and web pages must be UTF-8 without NUL. Anything else gets "That kind of file doesn't fit in Documents.". A rename keeps the kind: a new extension of another kind is refused.
- **Size**: at most 10 MB, counted on the base64 text before it is decoded. The base64 of 10 MB fits a call's body (`RPC_MAX_BODY`). SQLite takes up to 20 MB.
- **Limits**: 1,000 files and 512 MB per person, the trash included, and 200 folders, at most 8 levels under the personal folder. Each limit has its own sentence (`core.postgresDocuments.*`).
- **Text**: kept in `body` when the file is saved, for the viewer and the search. Text, Markdown and CSV are kept as written, a web page as its words (scripts and styles left out), and PDF, Word and Excel as `extractFile` (`src/core/wiki-extract.ts`) reads them, before the transaction opens. A file whose text can't be read is kept without it. Pictures have none. At most 400,000 characters.
- **Summary**: the one sent (up to 2,000 characters), or the first words of the text.

A file has one version. `version` is `1`, and `docText` or the download with any other version answer as for a file that isn't there.

The browser checks the 10 MiB limit before reading the file. For PDF, Word and Excel, the server starts a separate worker before opening the write transaction. At most two workers run at once. A third upload that needs a reader asks the person to retry. A worker gets 20 seconds and a 192 MiB limit on the old generation of its JavaScript heap. If extraction fails, the original file is still available and search can use the file name.

Removing a person blocks access to their files. Their rows remain in the database and count towards the size of a backup. The server has no automatic retention schedule.

## Trash and history

- `docTrash` sets `trashedAt`. The file stays in its folder and its name is free again there. Trashing it again changes nothing.
- `docRestore` brings it back, under the next free name if its own was taken meanwhile.
- `docPurge` deletes a trashed file and its history for good. A file not in the trash gets "Send the file to the trash before deleting it for good.".
- A trashed file can't be renamed or moved ("This document is in the trash. Restore it before changing it."). It can still be read and downloaded.
- `docHistory` lists `created`, `renamed` (the new name), `moved` (the folder's name), `trashed` and `restored` (the new name, when it changed), always by the file's person.

## Search

`docSearch({ q, folderId? })` returns the caller's files out of the trash whose name or text contains every word of `q`, case aside, latest first, at most 20. Words are matched literally: `%` and `_` are not patterns. With `folderId`, it searches that folder and every folder under it. Each hit has about 200 characters of text around its first word, or the file's summary.

## Downloads

The page asks for a file at `./doc/<id>/<name>` (`docUrl` in `src/shared/docs.ts`). The web server sends a signed-in request whose path passes `isDocumentPath` to `serveDocument(docs, req, res, url, person, fail)`, as it does for attachments (`src/server/postgres-attachments.ts`).

- Only the file's own person gets it, read from the database on every request. The server rejects missing sessions with 401 and foreign origins with 403. Once authenticated, the wrong person, file name or version gets 404.
- Pictures and PDFs are shown as themselves. Text, Markdown, CSV and web pages are shown as plain text, never as a page. Word and Excel files, and any file with `?download`, are only saved.
- Every answer has `nosniff`, a CSP sandbox, `cache-control: private, no-store` and `cross-origin-resource-policy: same-origin`. The file's name goes only in `Content-Disposition`, escaped by `attachment` (`src/server/guard.ts`).
- A database failure answers 503 and goes to `fail`; its error never reaches the page.

## Pages and concurrency

- After a change commits, the caller's own pages get a `docs` event and read again. No other person's pages hear of it. A refusal, or a call that changed nothing (trashing a trashed file, renaming to the same name), tells no page.
- A person's writes take turns under an advisory lock on their id, taken after the shared administration lock. Uploads at the same moment each count what the others committed, and two files of the same name at once get different names. Unique indexes hold the same in the database.

## The page

The Documentos screens in `src/renderer/src/components/docs/` offer only what answers: no new folders at the top, no Chegada (a file dropped on the page's background is ignored; a folder card still takes it), no questions to the documents, no "Send to the wiki" and no "Keep in Documentos" in the chat.

## Differences from SQLite

- Only personal folders. SQLite also has team folders with access rules, approval and Chegada.
- Files are in the database, not on disk, and nothing outside the app adds or changes them.
- One version per file. SQLite keeps older versions.
- The kind must agree with the bytes. SQLite trusts the extension.
- Web pages are shown as plain text. SQLite shows them in a sandboxed frame.
- Files are up to 10 MB, with per-person limits. SQLite takes up to 20 MB, with no limits.

## Tests

`test/postgres-documents-rules.test.ts` runs in the normal suite with no database: names, kinds, text, search words, how a file is served, the `/doc` route against a fake store, and refusals at the door.

`test/postgres-documents.test.ts` runs against real PostgreSQL servers in Docker, so it runs only with `POSTGRES_PROOF=1`:

```sh
POSTGRES_PROOF=1 npx vitest run test/postgres-documents.test.ts
```

`test/postgres-drizzle-schema.test.ts` compares the three tables exported by `src/core/postgres/schema.ts` with the migrated database.
