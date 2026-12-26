# PostgreSQL proof: restoring an installation

This page describes how to copy one installation of the [PostgreSQL proof](postgres-proof.md) and restore it in a new, empty place. Recovery starts with the people, messages and unread counts in the copy. It reapplies later channel removals, conversation deletions and permanent agent deletions. Keys and open invites from the copy stop working. People still here sign in again with new keys. The copy and the restoration work only on the proof's disposable installations. Nothing in the app uses them yet.

## Older desktop backups

This server cannot import a SQLite database or a desktop backup ZIP. An older client cannot trigger a backup or replace files over RPC. If a previous installation left a confirmed restore in the data directory, startup stops before connecting to PostgreSQL. Keep the original files and use the matching historical release for recovery.

The local export and restore code and its tests remain in Git at `74f631e6`. The current suite checks the startup guard, the server's refusal of the old requests and ZIP handling separately. The procedures below apply only to the PostgreSQL proof.

## Scope

A copy holds what an installation of the proof needs:

- its database, from `pg_dump --format=custom`: the schema, the rows, the identity in `meta.installation` and the record of migrations in `meta.schema_migrations`;
- its secrets: the server key and the passwords of the migration and application roles;
- `backup.json`, written last. It records the identity, the id of the installation's revocation registry, the migrations, the number of rows and a digest of each table, the server's version and the size and SHA-256 of each file.

The code lists the tables and migrations from the database. It doesn't name any. A copy taken after a new migration includes its tables and its entry in the record of migrations.

The dump includes documents, wiki content and attachments stored in PostgreSQL. The proof omits the `wa_*` schemas that hold WhatsApp device keys and contacts. The dump still includes WhatsApp application data. During reconciliation the proof deletes every number and its grants, contacts, messages and events from the restored copy. Protect the original dump. Provision a fresh link and pair the phone again after restoring. The copy excludes the revocation registry and any application content stored outside the database.

## The revocation registry

A copy holds the database as it was at one point. Restoring it alone would bring back the access people lost after that point, and the keys they had. The revocation registry closes that gap. Each installation has one file, `<installation id>.revocations.jsonl`, kept outside its directory and apart from its copies. In the proof it lives in `<root>-revocations/`, or in `POSTGRES_PROOF_REVOCATIONS`.

- A conversation entry names the conversation, the people who lost access, the remaining readers and the time. A deletion marks the entire channel or agent DM for removal. Closing a channel adds an entry even when everyone stays in it, and so does handing a closed channel to its next keeper. Letting someone in adds no entry.
- An agent deletion records the change id, agent id and time. An agent's name and handle can be reused, so recovery always identifies the original author by id. Archiving alone adds no entry.
- A new registry uses format 1. Deleting a conversation requires at least format 2. Deleting an agent requires format 3. An entry that takes no one out, for a channel closed with everyone in it or handed on, requires format 4. The file upgrades in the same write as the first entry that needs a newer format and never downgrades. Older readers reject an unknown format. Use a reader that supports the current registry even when restoring an older copy.
- The server writes the change's id to `channel_revocations` or `agent_revocations`, then forces the registry to disk as the last step before commit. If the registry can't be written or differs from the one the database names, the transaction rolls back.
- **Whose.** The first line names the installation by id, name and server key fingerprint, and gives the registry a random id. `prepare` writes that id to `meta.revocation_registry` once. A copy records it in `backup.json`. A registry of another installation, or one started over for the same installation, is refused.
- **Whole or refused.** The last line is a closing line with the number of revocations and the SHA-256 of everything before it. Each recording writes the whole file anew, forces it to disk and renames it over the old one. A file that is missing, unreadable, cut, ends in a partial line, lost a revocation, or whose last revocation changed, is refused as a whole.
- **Never started over.** If the database names a registry and the file is missing, `prepare` fails and doesn't make a new one.

Recovery checks each stored revocation against the registry by change id and the affected conversation or agent id. It reapplies only entries missing from the snapshot, even if a change committed during the backup or two changes share a timestamp.

A departure can name the next keeper of a closed channel, and a keeper can hand it on and stay. After each entry, the restore honours that choice only if the successor reads the restored channel. If the successor joined after the copy and the earlier keeper is still there, the earlier keeper looks after it again. When the keeper has gone and the successor joined after the copy, the earliest active reader takes over. The person id breaks ties on join time. An empty channel stays inaccessible. The restore never grants access to appoint a keeper.

## One recovery point

The copy opens a read-only `REPEATABLE READ` transaction with the migration credentials and exports its snapshot with `pg_export_snapshot()`. The identity, the row counts and digests, and `pg_dump --snapshot` all read that one snapshot. Writes committed after the snapshot stay out of the copy. The restore compares a digest of each table to check for accidental changes: the sum of the MD5 of each row, so the order doesn't matter and PostgreSQL holds one row at a time. It also checks the dump in 64 KiB chunks. These checks cannot authenticate a backup. The copy is refused if the database holds another identity or server key than the installation's files.

## Protecting the copy

- The copy goes to a directory that the copy creates. A directory that exists is refused, so a copy never writes over anything.
- The directory is the owner's alone (`0700`), and so are the files with secrets (`0600`). Its `.gitignore` keeps everything out of Git.
- `copy.json`, written first, marks the directory as a copy. Discarding a copy removes only a copy's files, and only in a directory with that marker.
- Errors and the commands' output name containers, volumes, ports and ids. They never print a password or a key. Programs in the container get the password through the environment, not the command line.

The copy isn't encrypted and stays on the machine that made it. Encrypting copies and keeping them on another machine, with keys kept apart, is still to do.

## Restoring

Restoring reads only the copy and the revocation registry. It never opens the original's directory or connects to its server. There is no way to restore without a registry. Its steps are:

1. Check the copy. Refuse it before making anything if `backup.json` or a file is missing, if a file's size or checksum differs from `backup.json`, if the server key isn't the installation's, if the installation isn't one of the proof's (`alpha` or `beta`), or if `backup.json` names no registry.
2. Check the target. The directory must not exist yet.
3. Check the registry before making anything. Refuse it if it is missing, damaged or cut, if it belongs to another installation, if its id isn't the one in `backup.json`, or if it is inside the copy or the target (compared by whole path components, through links).
4. Mark a new proof root.
5. Start a new server from the pinned image, with its own container, volume and local port, named after the new root's id. Write the secrets next to it.
6. Restore the dump with `pg_restore --exit-on-error --single-transaction --no-privileges`.
7. Compare the identity, the registry id, the migrations and each table's rows and digest with `backup.json`.
8. Apply the migrations this code has and the copy doesn't, as `prepare` does. A copy with a migration this code doesn't know is refused.
9. In one transaction, still with the migration credentials:
   - Refuse the registry if it lacks a revocation the copy holds. It is then older than the copy, or not complete.
   - Apply missing revocations in registry order. Record conversation changes in `channel_revocations`. For a conversation deletion, erase the whole channel or agent DM and preserve any board cards with an unavailable destination. For a membership change in a closed channel, remove the listed people. If the channel was open in the snapshot, close it and keep only people who read it in the snapshot and remained on the membership list after the change.
   - Record each agent deletion in `agent_revocations`. Keep the original author's name, messages, receipts and DM history. Clear the handle and instructions and prevent reactivation, even if the agent was active in the snapshot. If the snapshot predates the agent, record the deletion without creating an agent.
   - Disable wiki reading, [web pages](adr/0018-paginas-da-web.md) and the web search for every agent, including archived agents. The search's key waits for a check. Remove individual agent grants and clear `all_agents` on every team folder, including nested folders.
   - Pause every personal and channel routine and clear its next run time.
   - Mark pending and running agent requests as interrupted. The original server may have sent them after the copy. Completed replies stay in the conversation.
   - Take everyone out of the calls in the copy. Any media room that is still there closes when the server starts.
   - Expire open questions in private chats. A person may already have answered them after the copy.
   - Mark pending tool proposals as expired. Someone may already have approved or refused them on the original server. The channels, to-dos, routines, wiki pages and documents that were never made lose their text when the registry has their agent deleted. A call to a connected service that was running becomes `unknown`.
   - Delete every key in `person_keys`.
   - Mark every unused invite as taken back. Invites are never deleted, so the history limit stays.
10. Create the application role and its grants as `prepare` does. Until now nobody can sign in through the application's credentials.
11. Start the installation as its server would, with the application's credentials. Startup fails closed, as described in [Startup fails closed](postgres-proof.md#startup-fails-closed).
12. Write `installation.json`. Only from this step on can the installation be loaded and opened.

If any step fails, the restoration removes the container, the volume, the secrets and the new root, and reports what failed. No usable installation is left.

The restored installation keeps the original's id, server key and revocation registry. It stores the registry id but not its directory. When you set `POSTGRES_PROOF_ROOT` to the restored root, keep `POSTGRES_PROOF_REVOCATIONS` set to the directory you passed to `restore`. Otherwise `prepare` looks in `<restored root>-revocations/` and stops if it cannot find the original registry there. When constructing the chat in a test, pass that same directory to `revocationsOf(installation, dir)`.

### Restoring agent access

The registry cannot tell which [agent read grants](adr/0006-leitura-pelos-agentes.md) someone revoked after the snapshot. A stale grant could let an agent send newly restricted content to the model provider. The proof therefore clears even grants that were still valid. Review and grant wiki and folder access again as needed.

This reset preserves people's folder permissions and published replies. It applies only when restoring a disposable proof installation. An ordinary restart preserves the grants.

### Checking AI providers

A provider's key may have been replaced or removed after the snapshot. Every [AI provider](postgres-agents.md#ai-providers) connected in the app comes back waiting for a check, and its agents don't answer. In **People and roles**, an administrator checks each key, or replaces or removes it. The keys open because the restored installation keeps its id and `server.key`. A key in the server's settings isn't affected. An ordinary restart changes nothing.

### Signing in to subscriptions again

A copy doesn't carry the sign-ins of the [subscriptions](postgres-agents.md#subscriptions). Every account comes back as "Needs sign-in", with its name and the agents that chose it, and answers only its person, who may have stopped sharing it after the snapshot. That person signs in again. An administrator can remove it. An ordinary restart changes nothing.

### Checking connectors

Every [connector](postgres-connectors.md) comes back waiting for a check, and no agent has access to any. The access may have been taken away after the snapshot, or the token replaced. An administrator checks each connector, then gives the agents their access again. An ordinary restart changes nothing.

### Agents' browsers

Every [browser session](postgres-browser.md) comes back with nobody allowed to use it. Someone may have been taken off its list after the snapshot. A copy never has a session's sign-ins, but a runner still in place may keep them. An administrator lists its people again. An ordinary restart changes nothing.

### Connecting the agents' computer again

A restore removes every [runner](agent-computers.md) and the access of every agent to one, because a key may have been taken away after the snapshot. An administrator connects the computer again, with a new key, and turns on the agents. An ordinary restart changes nothing.

### Reviewing skills

Restoring a copy archives all active skills. An administrator must check the recipe text and agent assignments before reactivating each one. A deleted recipe can reappear in an older backup. An ordinary restart preserves the library as it was.

### Resuming routines

The original server may have run or cancelled a routine after the snapshot. A restore pauses all routines and keeps their schedules, past runs and notification preferences. Watching a routine only affects unread counts for people who can still read the channel.

In **Routines**, review the agent, destination, prompt and schedule before turning a routine back on. The owner can resume a personal routine. A channel routine needs an administrator with access to the channel. If a one-time date has passed, choose a new date first. The server calculates the next run from the time you turn the routine back on and skips missed runs.

### Signing in again

After a restore no key opens anything. `reissueKey` in `test/helpers/postgres-backup.ts`, or the `rekey` command, makes one new key for one person who is still here. A removed person, or an id that isn't there, gets no key. The key goes to a delivery callback inside the transaction that makes it. If the delivery fails, for example because the key file already exists, the transaction rolls back and no key is left. The `rekey` command writes the key to a new file readable by its owner alone and never prints it. A new key opens what the person reads now in the restored installation, nothing more.

### Limits

- Recovery can leave someone with less access than they had on the original server. It skips later grants and enforces a recorded removal even if the database commit subsequently failed. A handover whose commit failed is repeated too, unless the copy holds a later change of that channel. Review access before granting it again.
- The registry omits changes to installation membership, base and custom roles, what every member may do, what each member sees, and folder access. The commands on this page don't repeat them. A restore makes every recovered key stop working, so a person removed after the copy gets in only if someone runs `rekey` for them. Check the original's records before you do that. [`npm run restore`](backup.md#who-gets-in-afterwards) repeats them, for an installation, when it has a list of who may do what from after the backup.
- Documents, messages, wiki pages, what agents keep, and the cards and comments of a team's board deleted after the copy are back, and a document moved to a narrower folder is in the one it was in.
- The checksum detects accidental damage and missing lines. It cannot establish that a complete file is current. An older file containing every id in the snapshot can omit later removals. Keep the registry separate from backups and restrict writes to the installation's server.
- One process records to a registry at a time. The proof runs one server per installation.
- Connected pages and their events are kept in memory by `PostgresChat` and `ChatSessions`. A restored server starts with none.

## Commands

Run this example from the repository root with Node.js 24 and Docker after `npm ci`. It creates two disposable installations in a fresh temporary directory, copies one, removes both originals and restores from the copy and the registry alone. It then gives the owner a new key in a file only they can read. The subshell keeps the temporary paths separate from any existing `POSTGRES_PROOF_ROOT` and `POSTGRES_PROOF_REVOCATIONS`.

```sh
(
  set -eu
  work=$(mktemp -d)
  echo "Temporary directory: $work"
  export POSTGRES_PROOF_ROOT="$work/source"
  export POSTGRES_PROOF_REVOCATIONS="$work/registries"
  npx -y tsx@4.23.16 scripts/postgres-proof.ts prepare
  npx -y tsx@4.23.16 scripts/postgres-restore.ts backup alpha "$work/copy"
  npx -y tsx@4.23.16 scripts/postgres-proof.ts clean
  npx -y tsx@4.23.16 scripts/postgres-restore.ts restore "$work/copy" "$work/restored" "$work/registries"
  npx -y tsx@4.23.16 scripts/postgres-restore.ts check "$work/restored"
  npx -y tsx@4.23.16 scripts/postgres-restore.ts rekey "$work/restored" person-owner "$work/owner.key"
  rm "$work/owner.key"
  POSTGRES_PROOF_ROOT="$work/restored" npx -y tsx@4.23.16 scripts/postgres-proof.ts clean
  npx -y tsx@4.23.16 scripts/postgres-restore.ts discard "$work/copy"
  rm "$work"/registries/*.revocations.jsonl "$work/registries/.gitignore"
  rmdir "$work/registries" "$work"
)
```

`restore` takes the registry directory as a required argument. A missing or damaged file stops the command before it creates a server. If the restored database contains a revocation missing from the registry, the command removes the new server and its files before anyone can sign in. If a command fails, use the printed directory to locate the test files. Run `clean` with `POSTGRES_PROOF_ROOT` set to each remaining proof root and `discard` on the copy. Remove the registries only once no copy of the installation is left. Keep copies, registries, key files and restored installations outside Git.

## What was measured

The measurements come from a separate run of the backup and restore commands on December 18, 2026. The proof ran on an Apple silicon Mac with Docker in a Colima VM, with the image already pulled. The source server was stopped and its directory was made unreadable before the restore.

| Step | Time |
| --- | --- |
| Copy of `alpha` (12 tables, 13 rows, 26 KB dump), whole command | 0.66 s |
| Restore, whole command | 1.82 s |
| Restore: check the copy | 2 ms |
| Restore: create and start the server | 1,185 ms |
| Restore: `pg_restore` | 118 ms |
| Restore: check and open | 26 ms |
| Restore: total, as the code measures it | 1,332 ms |

The server reported PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5). The image, pinned by digest, is the one in the [proof's Version section](postgres-proof.md#version). These times were measured before the revocation registry was added to the restore.

These times cover only the small test installation. A larger database can take longer to dump and restore. A clean machine may also need to download the image. Measure recovery with a representative data set before choosing a backup schedule.

## What the tests check

`test/postgres-restore.test.ts` checks the following without a server:

- a copy is complete only with `backup.json` and every file it lists, of the listed size and checksum;
- a server key from another installation and an installation name outside the proof are refused;
- an incomplete copy is refused before the restoration makes anything;
- a copy is written only to a new directory, and only a marked copy is discarded.

With `POSTGRES_PROOF=1`, the test also checks the following on real PostgreSQL servers:

- People join `alpha` by invite. The owner lets Ana and Bia into the closed channel, and they talk. Bia is taken out, Ana replies in a thread, and Tito writes in the open channel. Duda is removed from the installation.
- A message Ana sends after the recovery point is fixed is in the original and not in the copy.
- The copy's directory and files are the owner's alone, and Git ignores them.
- The restoration runs while the original server is stopped and its directory is unreadable. The restored installation has the original's identity, with another container, volume and port.
- People, channel members, messages with their order, unread counts and reads match those from before the copy. No key is left, and nothing is taken away again, since nothing was taken away after the copy.
- On new connections, the old keys of Ana, Tito, Bia and Duda open nothing. Ana, Tito and Bia sign in with new keys. Duda, removed, gets no key. Each person's opening matches the one from before the copy.
- Ana reads the closed channel. Tito, who was never in it, and Bia, who was taken out, get nothing of it and can't write or mark it read there. Only the owner reads what the channel held before the first invite.
- After the restoration, a new message is written with the next order number, counts as unread for the owner and clears when the owner reads. Only the people of the channel hear of it.
- The original, started again, has the message sent during the copy and nothing written after the restoration. The other installation's tables are unchanged, and `verify` still passes.
- A separate copy of `beta` includes active and archived agents with wiki access and folder grants for individual agents and all agents. Restoring it clears both revoked and still valid grants while keeping people's individual and shared folder permissions.
- The same copy includes a channel routine with a subscriber. Every routine comes back paused with no next run. The schedule and subscription survive, and turning the routine back on skips the earlier time.
- Another copy holds a previously deleted agent, an active agent and an archived agent. After the snapshot, the test deletes the latter two and creates and deletes another agent. It checks that recovery applies the three later deletions once, keeps the original DM and author, refuses reactivation and allows a new agent to use the released handle.
- A missing `backup.json`, a missing secrets file and a dump cut short are refused before anything is made. A dump that was cut short before its checksum was taken is refused by `pg_restore`. A table that differs from `backup.json` fails the check. In both cases the restoration removes its container, volume and root, and no installation can be loaded. The error names no secret.
- A restoration never goes to a directory that exists, including the original's root.
- Cleaning the restored root removes one container and one volume. The original and the other installation still pass `verify`.

With `POSTGRES_PROOF=1`, `test/postgres-restore-revocation.test.ts` checks that restoring a copy preserves later channel removals.

- Bia leaves the closed channel before the copy. Caio leaves once the copy's snapshot is exported, before the copy is written. After the copy, Tito is let into the closed channel, the open channel is closed with only the owner and Ana in it, an invite is spent and another is taken back. Duda was removed from the installation before the copy.
- The registry is not in the copy, and each installation has its own.
- The restore runs while the original server is stopped and its directory is unreadable. It reapplies Caio's removal and the change that made the open channel private. Tito stays out of the closed channel because he joined it after the snapshot. A separate handover test checks both a successor present in the copy and a later arrival. In the latter case Ana keeps the channel.
- The keys of the copy open nothing, the three invites let no one in, and the history limit stays.
- With new keys, Bia and Caio are refused the closed channel's history, threads, reads, messages and replies, as someone else's conversation. Searching it finds nothing, their openings leave it out and they hear none of its events. Tito gets the same for the channel closed after the copy. Ana reads, searches and writes in both, and only the channels' people hear of it.
- A new key is made only for a person still here. When its delivery fails, no key is made.
- The same checks pass again after the restored server restarts. The other installation's tables and registry never change.
- A registry that is missing, cut before its closing line, missing its last revocation, cut in a line, changed in its last revocation, another installation's, started over, or kept in a folder named `..logs` inside the copy is refused before anything is made. If the registry lacks a revocation stored in the snapshot, the restore removes its container, volume and root. The error names no secret.
- A chat given another installation's registry refuses to take anyone out. A registry that can't be written rolls the change back and records nothing.
- Preparing the proof again with the registry missing fails and starts no new registry. With the registry back, it succeeds.

## Continuous integration

The **PostgreSQL proof** workflow runs `test/postgres-*.test.ts` with `POSTGRES_PROOF=1`, which includes these tests. It runs when the restore script, its helper, the migrations or `src/core/postgres/` change, as well as on the paths the proof already watches.

To run only the restore tests:

```sh
POSTGRES_PROOF=1 npx --no-install vitest run test/postgres-restore.test.ts test/postgres-restore-revocation.test.ts test/postgres-conversation-registry.test.ts --maxWorkers=2
```
