# Documentos on PostgreSQL

On an installation whose data lives in PostgreSQL, Documentos holds two kinds of folders. Each signed-in person keeps a personal folder, the folders they make inside it and the files in those. The team keeps its own folders: one at the top made by an owner or an admin, the folders inside it and their files, seen by the people its access names. `PostgresDocuments` in `src/core/postgres/documents.ts` holds the rules, with who sees what in `src/core/postgres/document-access.ts` and the checks that need no database in `src/core/postgres/documents-rules.ts`. `serveDocuments` in `src/server/postgres-documents.ts` registers the methods on the chat's pages, and `serveDocument` there serves the files. The shared contract uses `DocsTree`, `Doc` and `DocFolder` in `src/shared/docs.ts` and the methods in `src/shared/rpc.ts`. The tables are `document_folders`, `documents` and `document_events` (migration `0018_documents.sql`), with the team's scope, `document_folder_access` and the authors added by `0020_shared_documents.sql` and approval added by `0025_document_approvals.sql`, all described for Drizzle in `src/core/postgres/documents-schema.ts`. The access rule is the one the page shows: `personMay`, `effectiveAccess` and `visibleFolderIds` in `src/shared/doc-access.ts`.

The server handles all 24 document methods. The local test core refuses these calls and no longer opens `docs.db`, scans the documents directory or starts the local cataloguer. It leaves existing files and indexes untouched. This change does not import them into PostgreSQL. The SQLite comparisons below refer to the historical implementation that some tests still exercise directly.

The server asks for consent before catalogue suggestions and before answering a question. The older automatic filing and reminder rules are available for reference in revision `2b9f57af`. Only the remaining local storage tests use the directory and SQLite index directly.

## What it covers

| Method | What it does on PostgreSQL |
| --- | --- |
| `docs()` | The caller's personal folders and the team folders they see, with every file in them, the trashed ones included, and `can` (`view` or `edit`) per folder. Makes their personal folder the first time they look. |
| `docFolderSave` | Makes a folder, or renames, describes, moves or shares one (below). |
| `docFolderRemove` | Removes a folder when nothing is left in it. |
| `docAdd` | Keeps a file in a folder the caller may change. |
| `docSaveArtifact` | Copies a chat attachment, sent by a person or [made by an agent](postgres-agents.md#files-the-agent-makes), into a folder after confirmation. |
| `docByArtifact` | Links readable attachments to their current visible copies. |
| `docAddVersion` | Replaces the current bytes with a new upload in the same format. |
| `docRestoreVersion` | Makes a previous revision current by creating another version. |
| `docRename`, `docMove` | Renames a file, or moves it to another folder the caller may change. |
| `docTrash`, `docRestore`, `docPurge` | Sends a file to the trash, brings it back, or deletes it for good. |
| `docText` | The file's text, for the viewer. |
| `docHistory` | The file's versions and what happened to it, as far as the caller may know. |
| `docSearch` | Finds the files the caller sees, by name and text. |
| `docAsk` | Answers one question from files the person can read, after confirmation. |
| `docDecide` | Approves a file that waits in a team folder that asks for approval, or sends it back with what to change. |
| `docToWiki` | Copies one current version to [team sources](postgres-wiki-sources.md). The caller needs edit access. The folder must be visible to everyone. Sending the same version again returns its existing copy. |
| `docMakeOfficial` | Makes a draft, or a file that waits, count as it is. |

## Private arrivals and reminders

Chegada stores each upload in the sender’s personal folder (`docInboxAdd`). The default choice sends nothing to AI. Opting in for that file lets the configured service receive its name, up to 12,000 characters and up to 40 visible paths of editable team folders. The service can suggest a name, folder, summary and up to six future dates. If the sender has a review in progress or the installation has two, the server refuses the request for analysis before saving. The sender can save without analysis or try later. Once accepted, the upload commits before the service call. The page waits for the suggestion before offering the next file. After a lost response, check the personal folder before retrying.

Only the uploader sees suggestions. A move requires the reviewed version and, for a team destination, its current audience. `docUnfile` can return a filed document to the uploader’s personal folder only if nobody else can see it. New versions discard the earlier suggestions and dates.

Upcoming dates appear in the uploader’s inbox while they can edit the file. Dismiss one with `docDateDismiss` or review the text and choose a private agent conversation. `docRemind` needs confirmation and creates one personal routine at 09:00 server time on that date. Its prompt quotes the reviewed label as data. The routine stays independent of the original file, including after removal. Deleting the routine also removes its date from the inbox.

A reminder takes one of the agent's 10 places for enabled routines. [The limit](postgres-routines.md#how-many-an-agent-may-have) is the same as in the routines screen, with the same refusal.

## Saving a chat attachment

Choose a destination and confirm the copy in the chat. The caller needs access to the original message and permission to edit the destination. For a team folder, the server checks the audience the page confirmed. File limits, type checks and approval rules are the same as for an upload. The server checks access, audience and the original bytes again after extracting text, before it writes.

The copy has its own bytes. Folder readers can open it even if they cannot read the conversation. Removing access to the conversation or deleting the message leaves the copy in place. Its public history contains no chat reference. The link in `document_attachments` (migration 0037) disappears when either side is deleted.

The chat shows a link only while the caller can see both sides. The link opens the newest visible copy outside the trash. A repeat save reuses a copy in the confirmed destination only. Choosing a different folder creates a separate copy there. People can keep independent copies in folders they do not share.

## Asking about files

Each question requires confirmation, including a retry. Choose a file, a folder and its visible descendants, or all visible files. The server checks the caller's `talk_to_agents` permission and current access to each file. A person can ask directly without giving an agent access. Ordinary searches stay local to the installation.

The service receives the question, file names and up to six excerpts of 1,500 characters each. A question about one file with no match in its text can send the first 6,000 characters of that file. The server skips the trash, drafts and files awaiting approval, even when they have an earlier approved version. It sends no file bytes or conversation history. The answer cites numbered excerpts. The server supplies the links and preview text.

The server allows one question per person at a time. It checks every file it sent again before returning an answer. Losing access, replacing, moving or renaming a file invalidates the result. The page clears displayed answers when its documents change and warns if this interrupts an outstanding question. The service can still charge for a request it received.

## Who sees what

- **Personal**: a personal folder, every folder under it and their files belong to their person alone. The owner of the installation and the admins neither read, find nor change another person's, and no answer (the tree, a search, a history, an error, an event) tells them it exists: the server never even reads someone else's personal folders.
- **Team**: a team folder is seen and changed by the owner and every admin, and by the people its access names: `everyone` (`view` or `edit`, the whole team) and `people` (`view` or `edit` per person). A folder with `access: null` follows the nearest folder above that says one; with nothing said up to the top, only the owner and the admins see it. A folder that says its own access replaces what it would inherit, so it can open to fewer people than its parent. Someone who sees a folder but not its parent sees it at the top.
- An owner or admin may let an agent read a team folder or allow every agent, including future ones. One still [in test](postgres-agents.md#testing-before-the-team-sees-it) reads only the folders that name it. Subfolders inherit these grants until they set their own access. Omitting `allAgents` keeps its value and sending `null` clears it. A personal folder cannot grant access. The server refuses sector grants and agent writes. See [Reading the wiki and documents](postgres-agents.md#reading-the-wiki-and-documents).
- The database holds the split whatever the application sends. A row is personal (`owner` set, `team` false) or the team's (`owner` null, `team` true), and composite foreign keys keep a folder's parent and a file's folder of the same kind, a personal one of the same person. `document_folder_access` names only a team folder.
- The server reads the caller again from the database by the id its sign-in found, in the same transaction, with their role. A person who was removed is refused with "You may not do that." from the commit of their removal on. Their personal files stay private until the owner purges them. [Voluntary departure](postgres-person-exit.md) deletes those files immediately. The team keeps any shared files they added.
- An id the caller may not see gets "That document doesn't exist, or you don't have access to it." or "That folder doesn't exist, or you don't have access to it.", the same as an id that never existed, was purged, or comes from another installation. Where the caller sees a folder but may not change it, a change gets "You may not do that.".
- Each installation is its own database.

## Sharing

`docFolderSave` with `access` decides who sees a team folder. Left out, the access stays; `null` makes the folder follow the one above; an object says it here.

- **Owner and admins** change any team folder's access, give `everyone`, and switch a folder between its own access and the one above.
- Editors can change files and create subfolders. Only owners and admins can change who has access, including through a direct request.
- Taking access away holds from its commit on: the next read, search, history, text or download refuses as for a file that isn't there. A person named on a folder who is later removed stops counting at once and drops out of `access` the next time it is written.
- A person given access keeps it if whoever gave it later loses theirs: access belongs to the folder, not to who gave it.

## Folders

- Each person has one personal folder, with no parent. It is made by the first `docs()` call. Two first calls at the same moment still make one. Its name and description come from the installation's language when it is made ("Only mine").
- A folder with `parentId: null` is a team folder at the top, made only by an owner or an admin ("Only the owner or an admin can do that."). Two at the top never share a name, case aside.
- A folder inside a personal folder is personal; inside a team folder it is the team's. Making one needs a change of its parent. Only an owner or an admin gives a new team folder its own access.
- A folder never changes hands. A personal folder moves only under the same person's folders, a team folder only under the team's or to the top, and only by an owner or an admin, since moving it changes who sees what is in it. Anything else gets "You may not do that.". Not inside itself ("A folder can't go inside itself.") and not deeper than 8 levels.
- A folder's name is cleaned like a file's (below), without an extension. An empty name gets "Give the folder a name.". A name already used beside it, case aside, gets the next free one: `Contratos (2)`.
- The personal folder keeps its name and its place. Only its description (`rule`, up to 5,000 characters) changes.
- `docFolderRemove` removes only a folder with no folders and no files in it. Files still in the trash get "This folder still has files in the trash.". The personal folder stays. A team folder is removed by an owner, an admin or whoever made it, while they may change it.

## Files

- **Name**: written one way (NFC), with no path separators, no control characters and none of `\ / : * ? " < > |`, single spaces, no leading or trailing dots or spaces, at most 120 characters. The extension is letters and digits after the last dot, kept apart so a long name never cuts it. A name is never a path: `../../etc/passwd` becomes `-..-etc-passwd`. A name already used in the folder, case aside, gets the next free one: `nota (2).txt`.
- **Kind**: from the extension (`docKind` in `src/shared/docs.ts`), and it must agree with the bytes. A picture must start like a PNG, JPEG, GIF or WebP, a PDF like a PDF, a Word or Excel file like a zip. Text, Markdown, CSV and web pages must be UTF-8 without NUL. Anything else gets "That kind of file doesn't fit in Documents.". A rename keeps the kind: a new extension of another kind is refused.
- **Size**: at most 10 MB, counted on the base64 text before it is decoded. The base64 of 10 MB fits the body of a call that carries files (`RPC_MAX_BODY`, `src/server/rpc-body.ts`). SQLite takes up to 20 MB.
- **Limits**: 1,000 files and 512 MB per person, the trash included, and 200 personal folders; 10,000 files and 4 GB for the team, the trash included, and 2,000 team folders; at most 8 levels under the personal folder or a team folder at the top; 200 people named on one folder. A file moved between personal and team counts against the side it goes to. Each limit has its own sentence (`core.postgresDocuments.*`); the team's reuse the personal ones' words.
- **Who owns it**: a file in a team folder is the team's from the start; `createdBy` and `updatedBy` say who added and last changed it.
- **Changing hands**: only `docMove` does it, never a rename, a trash or a restore. Its person moving a personal file into a team folder they may change gives it to the team. A team file goes into someone's personal folder only when no one else still here sees it where it is ("Other people see this document, so it does not go to a personal folder.").
- **Text**: kept in `body` when the file is saved, for the viewer and the search. Text, Markdown and CSV are kept as written, a web page as its words (scripts and styles left out), and PDF, Word and Excel as `extractFile` (`src/core/wiki-extract.ts`) reads them, before the transaction opens. A file whose text can't be read is kept without it. Pictures have none. At most 400,000 characters. A file returned without text carries `textless: true`; the reading pane keys on it, so the text an identical re-upload fills in opens without a new version.
- **Summary**: the one sent (up to 2,000 characters), or the first words of the text.

The browser checks the 10 MiB limit before reading the file. For PDF, Word and Excel, the server starts a separate worker before opening the write transaction. At most two workers run at once. A third upload that needs a reader asks the person to retry. A worker gets 20 seconds and a 192 MiB limit on the old generation of its JavaScript heap. If extraction fails, the original file is still available and search can use the file name. If [the server stops](server.md) first, the file is not kept: its reader ends at once, or it leaves the line, and the person is told to try again. A file already read is saved before the server ends.

Removing a person blocks access to their personal files. Their rows remain in the database and count towards the size of a backup. The server has no automatic retention schedule.

## Versions

Migration `0021_document_versions.sql` starts each existing file at version 1. The document row keeps the current bytes, extracted text and summary. Replacing a file copies its previous contents to `document_versions` and updates the file and its history in one transaction. Restoring revision 1 of a two-version file creates revision 3. A file can have up to 1,000 versions.

In Details, open Versions to upload a replacement. The editor confirms the folder before either operation and supplies its id and current version number. An edit made against an older version or a different folder fails. For team folders the editor also sends a fingerprint of the effective grants and active membership. Changes to either invalidate the confirmation. The server checks edit access again after extracting text. Uploading the current bytes again leaves the version, history, approval status, suggestions and dates intact. The server compares content hashes after checking the editor, version, folder, audience and file format. If the file has no extracted text because an earlier read failed, the new read fills in the text and an empty summary, so viewing, search and questions work. Text that is already there is kept. An explicit restore still creates a revision, even if its bytes match the current file. A separate upload with the same name still makes a separate file.

Search covers the current file. Readers can open a previous version from the history or request it with `?v=N`. The server checks the current folder on each request. When someone moves their own file into a shared folder, older personal revisions and their events stay private. The person who uploaded the revision sees its original author and time. For readers who cannot see the private upload, the history shows who shared that revision and when. The version numbers keep their original order and can have gaps for other readers. An editor who can see a private revision may deliberately restore it as a new shared revision. Moving a file between team folders moves its team history with it.

The current file counts against the destination quota. Archived versions keep their original quota, even after a move. Old personal drafts stay on the original person's quota. Team revisions stay on the team quota. Trashing a file releases no space. Purging it deletes all its revisions.

## Approval

A team folder can ask for approval, as on SQLite. The rules are in `src/core/postgres/document-approvals.ts`, applied by `PostgresDocuments` inside the same write as the save, move or decision. Migration `0025_document_approvals.sql` adds `document_folders.needs_approval` and, on `documents`, `status` (`draft`, `review`, `official` or null), `official_version`, `status_by`, `status_at` and `status_note`.

- **Who switches it**: `docFolderSave` with `needsApproval`, only on a team folder, only by an owner or an admin ("Only the owner or an admin can do that."). Left out, or sent as it is, it stays, so an editor can rename a folder that asks. On a personal folder it gets "A personal folder cannot be shared.", and the database refuses it too (`document_folders_approval`). A folder under one that asks follows it, whatever its own value says.
- **Who decides**: the owner and the admins who see the folder. This is the difference from SQLite, where what waits comes from agents and the scan and anyone who may change the folder also decides. Here only people save, so with that rule nothing would ever wait: an editor's save waits for an owner or an admin.
- **Saving** (`docAdd`, `docAddVersion`, `docRestoreVersion`, and approving [a document an agent proposed](postgres-agents.md#a-document)) in a folder that asks: the decider's own save is `official` at that version. Anyone else's is `review`, keeping the version approved before in `officialVersion`. A file saved before the folder asked counts its previous version as approved. Outside such a folder a save leaves no status, a draft included.
- **Moving** (`docMove`) into a folder that asks: a file with a status keeps it; one without waits, or is official when the decider moves it. Out of one: `review` and `official` are cleared, and a draft stays a draft with its note. A rename keeps the status. Trashing and restoring keep it too, but a trashed file waits for no one.
- **Switching it off, or moving a folder out from under one that asks** (an owner's or an admin's move): every file under it in a folder that no longer asks loses `review` and `official`. A draft stays a draft. Switching it on changes no file until it is saved or moved.
- Both `docDecide({ id, ok, note?, version })` and `docMakeOfficial({ id, version })` require the version shown to the person. The server checks the current status and version again when it writes. If a new upload won the race, the person must reopen the file.
- An owner or admin can approve a file in review or ask for changes. Approval marks the reviewed version official. A request for changes requires a note of at most 2,000 characters. The file becomes a draft and keeps the previous official version. History shows the first 300 characters of the note.
- An owner or admin can also mark a draft or pending version official. Outside a folder that requires approval, any editor can clear a draft's status. Moving a file out of a folder that requires approval clears its official designation. Moving it back as an editor starts a fresh review.
- `waitingFor` returns the newest 30 files awaiting the caller's review, with paths through visible folders. Both the opening and the inbox request include this list.
- **Who is told**: as for every write, everyone who sees the folder, after the commit. A refusal or a decision already taken tells no one. There is no agent to tell about a request for changes: the editor reads the note on the file.
- **Losing the right**: the decider is read again in the transaction. An admin made a member decides nothing from that commit on, even if named as an editor, and an editor who loses the folder no longer sees the file. Someone removed gets "You may not do that.".
- People who can see a file read its newest version with its status. Agents can search, list and read only the latest official version while a draft or review is pending. With no official version, the file stays out of those results. An archived personal version stays private after a move to the team.

## Trash and history

- `docTrash` sets `trashedAt`. The file stays in its folder and its name is free again there. Trashing it again changes nothing.
- `docRestore` brings it back, under the next free name if its own was taken meanwhile.
- `docPurge` deletes a trashed file and its history for good, with the words of [the proposal](postgres-agents.md#a-document) when an agent proposed it: in a personal folder by its person, in a team folder only by an owner or an admin. A file not in the trash gets "Send the file to the trash before deleting it for good.".
- A trashed file can't be renamed or moved ("This document is in the trash. Restore it before changing it."). It can still be read and downloaded.
- Trashing and restoring a team file needs a change of its folder.
- `docHistory` lists `created`, `renamed` (the new name), `moved` (the folder's name), `trashed` and `restored` (the new name, when it changed), `version`, `reverted`, `approved`, `changes-asked` and `made-official`, each with who did it. What happened while a file was someone's personal one stays theirs to read after it goes to the team (`private_to`). A move names the folder only to whoever sees that folder now; anyone else gets an empty detail, so a history never names a folder its reader can't see.

## The team's log

Some changes leave nothing in the file's own history that others can read. The server records them in `activity`, in the transaction of the change (`src/core/postgres/activity.ts`). A refusal, a rollback or a change that failed to record leaves neither the change nor the entry.

| Entry | When | What it says |
| --- | --- | --- |
| `document.folder_access` | A saved folder's access changes for people or agents: its own, or the one it gets from above after a move | The folder's path after the change |
| `document.to_personal` | `docMove` or `docUnfile` takes a file from a team folder to a personal one | The path of the folder it left |
| `document.deleted` | `docPurge` deletes a team file | The file's name and its folder's path |
| `routine.created` | `docRemind` makes a reminder | That the routine is personal, as for [any routine](postgres-routines.md#the-teams-log) |

Each entry has the person, the time and the id of the folder, file or routine. None has a document's text, a personal folder's name or anything about a file that was only ever in a personal folder. A file taken to a personal folder is private from then on, so its name is left out too.

A change to a folder that others inherit from makes one entry, for the folder that was changed. A new folder's first access makes none. Changes to people and agents that affect who sees a folder have their own entries, such as `person.role` and `agent.deleted`. Nothing empties the trash by itself, and agents cannot change documents.

The owner and the admins read these entries in [team history](postgres-team-history.md). They see every team folder. The `audit` list for holders of `manage_members` leaves them out, because those people may not see the folders.

## Search

`docSearch({ q, folderId? })` returns the files the caller sees, out of the trash, whose name or text contains every word of `q`, latest first, at most 20. Both this search and the agent's `docs_search` ignore case and Portuguese accents. Searching for `orcamento` finds `Orçamento` and keeps the original spelling in the excerpt. `document-search.ts` rewrites the query as a pattern and leaves the texts alone, so the excerpt is cut from the text as it was written, and the same matches come back whatever the database's locale. The accents ignored are those of `áàâãäéèêëíìîïóòôõöúùûüçñ`, composed or decomposed; a letter with any other mark, such as `å`, matches only itself. The agent matches its query as a phrase against the current filename and the summary and text of a readable version. Words are matched literally: `%`, `_`, `\`, `.` and `*` are not patterns. With `folderId`, it searches that folder and every folder under it that the caller sees; a folder they don't see gets "That folder doesn't exist, or you don't have access to it.". Each hit has about 200 characters of text around its first word, or the file's summary. No index serves a search inside words, so each one reads every text in its folders: one to three seconds for 3,000 files of 94,000 characters each.

## Downloads

The page asks for a file at `./doc/<id>/<name>` (`docUrl` in `src/shared/docs.ts`). The web server sends a signed-in request whose path passes `isDocumentPath` to `serveDocument(docs, req, res, url, person, fail)`, as it does for attachments (`src/server/postgres-attachments.ts`).

- Only someone who sees its folder gets it, asked of the database on every request. The server rejects missing sessions with 401 and foreign origins with 403. Once authenticated, the wrong person, file name or version gets 404.
- Pictures and PDFs are shown as themselves. Text, Markdown, CSV and web pages are shown as plain text, never as a page. Word and Excel files, and any file with `?download`, are only saved.
- Every answer has `nosniff`, a CSP sandbox, `cache-control: private, no-store` and `cross-origin-resource-policy: same-origin`. The file's name goes only in `Content-Disposition`, escaped by `attachment` (`src/server/guard.ts`).
- A database failure answers 503 and goes to `fail`; its error never reaches the page.

## Pages and concurrency

- After a change commits, and only then, the store calls `told` with everyone who saw the changed folders before it or sees them after it, the people who just lost a folder included, among the people still here. `serveDocuments` sends each of them a bare `{ type: 'docs' }`, which names no folder, file or title, and their pages read `docs()` again and get only what they may see. A change in a personal folder tells its person alone. A refusal, a rollback, or a call that changed nothing (trashing a trashed file, renaming to the same name, saving an access as it was) tells no page.
- Every Documentos write takes its turn under one advisory lock, after the shared administration lock (role changes take it exclusively). An access taken away, a move and an upload never interleave: an upload either commits before the access goes or is refused. Uploads at the same moment each count what the others committed, and two files or two folders of the same name at once get different names. Unique indexes hold the same in the database. Reads run on one snapshot (`REPEATABLE READ READ ONLY`).

## The page

Dropping a file on the page background sends it to Chegada when the server offers `docInboxAdd`. Dropping a file on a folder card uploads it to that folder.

## Differences from SQLite

- Team folders support read grants for named agents and for all agents. The server does not support sectors or agent writes. An agent can [propose a new text file](postgres-agents.md#a-document) in a folder it reads, and it is the person who approves that saves it.
- In a folder that asks for approval, only the owner and the admins decide, and an editor's save waits for them. On SQLite anyone who may change the folder decides, and what waits comes from agents and the scan.
- Files are in the database, not on disk, and nothing outside the app adds or changes them.
- The kind must agree with the bytes. SQLite trusts the extension.
- Web pages are shown as plain text. SQLite shows them in a sandboxed frame.
- Files are up to 10 MB, with per-person limits. SQLite takes up to 20 MB, with no limits.

## Tests

The document version tests cover stale edits, restoration, quota accounting and audience changes. The browser tests open and restore a previous revision and revoke a folder grant during a search.

`test/postgres-documents-rules.test.ts` runs in the normal suite with no database: names, kinds, text, search words, how a file is served, the `/doc` route against a fake store, and refusals at the door.

`test/postgres-documents.test.ts` (personal folders) and `test/postgres-documents-team.test.ts` (team folders: who sees what, granting and revoking access, refusals for agent writes and sectors, files changing hands, histories, events after the commit, and writes in turns) run against real PostgreSQL servers in Docker, so they run only with `POSTGRES_PROOF=1`:

```sh
POSTGRES_PROOF=1 npx vitest run test/postgres-documents.test.ts test/postgres-documents-team.test.ts test/postgres-document-versions.test.ts
```

`test/postgres-document-audit.test.ts` covers the team's log: each entry, a refusal and a rollback leaving none, who reads them, and the limit on reminders when two are asked at once. Run it with `POSTGRES_PROOF=1`.

`test/postgres-document-approvals.test.ts` covers approval: who switches it and where, what a save, a move and a restore leave, decisions on a stale version, a decision racing a new version, a demoted admin or an editor who lost the folder, and what is cleared when a folder stops asking. Run it on the disposable PostgreSQL installations with `POSTGRES_PROOF=1`. `test/postgres-document-approvals-ui.test.tsx` runs in the normal suite: who gets "Approve", "Ask for changes" and "Mark as official" on PostgreSQL and on SQLite, and what the page sends.

`test/postgres-drizzle-schema.test.ts` compares the Drizzle tables with the migrated database, including folder grants and file versions.
