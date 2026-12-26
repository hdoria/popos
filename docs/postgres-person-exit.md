# Leaving an installation and purging personal data

The server gets the caller's identity from the session. [PostgresAdministration](../src/core/postgres/administration.ts) checks that person's current role under the administration lock.

| Action | Who can act | Result |
| --- | --- | --- |
| `removePerson({ id })` | Someone who may [remove the target](postgres-administration.md#who-may-change-what) | Ends access and records `person.removed`. Personal notes, tasks, profile picture and private summaries go immediately. The private conversations and documents remain until a purge. |
| `leave()` | An active member or administrator | Ends the caller's access and purges their private data in one transaction. Records `person.left`. |
| `purgePerson({ id })` | The owner | Purges an already removed account once and records `person.purged`. |

Removal and voluntary departure both drop custom roles and revoke unused invites from the departing person. A closed channel they looked after [passes to its longest-standing active reader](postgres-channels.md#when-someone-leaves-the-installation), if any. The channel history names the successor. Nobody gains access. The server receives the changes to channels, sign-ins and invites only after commit. A failure to record the activity rolls back the whole operation.

## What ends at once

Removal and voluntary departure end what the person had under way with the agents, in the same transaction:

- Their replies, waiting or being written, are cancelled. After the commit the server drops the call to the AI provider, and the place goes to the next reply in the queue. A provider can still charge for a call that was dropped.
- Their proposals waiting for approval and the questions an agent asked them expire. Nobody else could decide them.
- Their routines go off, and their own runs end. A run of a shared routine that someone else started isn't theirs. It [goes on if it had looked nothing up](postgres-routines.md#changed-while-it-runs).

Nobody else's reply ends with theirs, not even in the same conversation. The exception is one answered through [their AI subscription](postgres-agents.md#whom-a-subscription-answers), which goes with them. If the operation rolls back, the replies go on and no call is dropped. `stopWorkOf` in `src/core/postgres/person-suspension.ts` does it, for a [suspension](postgres-suspension.md) too.

## What a purge deletes

- The person's conversations with agents, including messages, attachments, question drafts, replies, approvals and routines in those conversations.
- Personal document folders and files, including trash. Moving a file to a team folder can leave [private versions and events](postgres-documents.md) on the shared file. A purge deletes those rows and the person's individual folder grants.
- Personal routines, including those that target a channel. A shared channel routine stays.
- Personal notes and tasks, read positions, unread counts, message receipts, the [receipts of what they imported](agent-transfer.md#importing) and private instructions for retrying an agent reply.
- What agents [keep](postgres-agent-memories.md) of those conversations, and what was proposed to them to keep, wherever they asked for it.
- Requests to change something in a [connected service](postgres-connectors.md#approve-a-change), with their arguments, including those asked in channels.
- The [pages of the wiki](postgres-agents.md#a-page-of-the-wiki) an agent proposed to them, wherever they asked for them. The ones they approved stay in the wiki.
- The topic of a channel that an agent proposed to them, wherever they asked for it. The proposal and the channel's name stay, and so does the channel they approved, with its topic.
- Their name on what the AI spent for them outside an agent's reply. [The totals](postgres-reports.md#behind-the-scenes) stay.
- Their name on the cards of a [team's board](postgres-team-board.md) and on [what they said there](postgres-team-board.md#comments). The cards and the comments stay.
- Their place on the lists of who may use each [agent's browser](postgres-browser.md), which removal already takes away.
- Profile description, picture, preferences, access settings and device records. Only revoked key hashes and their revocation records remain so an old cookie still gets a signed-out response.

## What stays

Channel history and conversations between two people keep their messages, authors and attachments. What an agent keeps of a channel stays too, with who approved it. Team documents, their shared revisions, published wiki copies, agents and audit entries remain. A published answer may contain words from a private instruction.

The account keeps its ID and name for attribution, along with its base role, creation time and original `removed_at`. [Migration 0036](../db/migrations/0036_person_purge.sql) adds `purged_at`. A purged account must remain removed. A second purge cannot change either timestamp.

Administrators see departures from the last 30 days. The owner also sees older accounts awaiting a purge. There is no scheduled purge. Deletion applies to the live database. Earlier backups can still contain private data. When [restoring a backup](postgres-restore.md), reapply subsequent removals and purges before reopening the installation. The channel revocation registry does not replay account purges.

## Verification

With Node.js 24 and Docker, run the [PostgreSQL proof](postgres-proof.md) against disposable installations.

```sh
POSTGRES_PROOF=1 npm test -- test/postgres-person-exit.test.ts test/postgres-removed-person-replies.test.ts test/postgres-drizzle-schema.test.ts
```
