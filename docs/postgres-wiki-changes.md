# Wiki change packages on PostgreSQL

The installation shares one [wiki](postgres-wiki.md). A proposal describes edits for the team to review. It leaves the published pages, search results, agent reads and page history alone until the owner or an administrator accepts it. Every present person can open a proposal. The server reads the person's current role from the database under the shared administration lock before a decision.

## Proposing a package

Ingestion uses `proposeWikiChange(db, actorId, { ops, reason?, source? }, now)` from `src/core/postgres/wiki-changes.ts` after verifying the signed-in person and taking `WIKI_LOCK` in the same transaction. The source must match the id, title and file of a shared source still in the installation. The server supplies the author. `PostgresWikiChanges.propose` opens its own transaction for a caller outside ingestion. There is no RPC to submit arbitrary operations.

One package holds 1 to 32 operations. Their combined text, including both sides of replacements, is limited to 1,000,000 characters. A reason may contain up to 2,000 characters. The server checks the operations, the normalized titles, the passages and the resulting page sizes when storing the proposal and again on approval.

- `create` needs a free title and text. It may supply the page kind.
- `append` adds text to an existing page. A named section receives the text before the next heading of the same or higher level. A missing section gets a level-two heading.
- `replace` swaps the first exact occurrence of a nonblank passage. The replacement is literal. An explicit empty replacement removes that passage.

Several operations on the same page run in order and produce one version. Alternate spellings share a page key. An edit preserves the title, kind and metadata. Each version records the person who approved the change.

## Reviewing and deciding

| RPC | Result |
| --- | --- |
| `wikiChanges({ state? })` | Up to 200 packages, newest first, optionally filtered by state. |
| `wikiChange({ id })` | One package or `null`. |
| `wikiApplyChange({ id })` | The package after approval, or `conflict` if a page moved on. |
| `wikiRefuseChange({ id })` | Marks a pending or conflicting proposal as refused. |
| `wikiApplyWaiting({ ids })` | Approves exactly the displayed pending packages, oldest first, and returns `{ applied, left }`. |
| `wikiUndoChange({ id })` | Reverses an applied package if every affected page is still at the version written by that package. |

Migration `0031_wiki_changes.sql` stores the original page hashes, including a null base for each new page. Approval compares every base under the same lock that serializes manual saves. A newly occupied title also counts as a conflict. Either all the edits land with their history and decision, or none do.

Approval requires the ids of the 1 to 200 pending proposals visible in the panel. Conflicts are excluded. Under the wiki lock, the server compares these ids with the newest 200 pending proposals, using the same order as the list. Missing, duplicate or stale ids cause a refusal before any edits. If another proposal arrives or someone else decides a visible proposal first, review the updated list before approving again. Older proposals outside the window stay pending.

Batch approval can build on earlier changes made in the same transaction against the same original page. A human edit since proposal keeps the package in conflict. If a replacement no longer fits or a page limit is reached, the server rolls back that package to its savepoint and counts it in `left`. A database failure rolls back the entire call. The server sends one `wiki` event after a committed change and none for a repeated decision or failed call.

Undo checks the latest version ids before writing. This also protects a page that someone deleted and recreated with identical text. A reversal writes a new version restoring the previous body or deleting a page the package created. The original versions stay in history. Removing a source refuses its pending and conflicting proposals in the deletion transaction. Applied packages retain their versions and can still be undone.

## Verification

Run `npx vitest run test/postgres-wiki-changes-rules.test.ts` for operation validation, canonical keys, literal replacements and RPC arguments. With Docker available, `POSTGRES_PROOF=1 npx vitest run test/postgres-wiki-changes.test.ts test/postgres-drizzle-schema.test.ts` exercises the stores, access changes, transaction rollback, simultaneous approvals, conflict handling, source deletion, undo, installation isolation and the migrated schema.
