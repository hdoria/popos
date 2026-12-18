# PostgreSQL proof: restoring an installation

This page describes how to copy one installation of the [PostgreSQL proof](postgres-proof.md) and restore it in a new, empty place. The restored installation has the same people, channel members, messages and unread counts as the original at the copy's recovery point. People who sign in again get the same access. The copy and the restoration work only on the proof's disposable installations. Nothing in the app uses them yet.

## Scope

A copy holds what an installation of the proof needs:

- its database, from `pg_dump --format=custom`: the schema, the rows, the identity in `meta.installation` and the record of migrations in `meta.schema_migrations`;
- its secrets: the server key and the passwords of the migration and application roles;
- `backup.json`, written last. It records the identity, the migrations, the number of rows and a digest of each table, the server's version and the size and SHA-256 of each file.

The code lists the tables and migrations from the database. It doesn't name any. A copy taken after a new migration includes its tables and its entry in the record of migrations.

The proof keeps no files on disk besides its identity and secrets. Settings, documents, the wiki, WhatsApp, pictures and attachments are not part of it, so a copy doesn't include them.

## One recovery point

The copy opens a read-only `REPEATABLE READ` transaction with the migration credentials and exports its snapshot with `pg_export_snapshot()`. The identity, the row counts and digests, and `pg_dump --snapshot` all read that one snapshot. Writes committed after the snapshot stay out of the copy. The restore compares MD5 digests of each table's rows in text order to check for accidental changes. These checks cannot authenticate a backup. The copy is refused if the database holds another identity or server key than the installation's files.

## Protecting the copy

- The copy goes to a directory that the copy creates. A directory that exists is refused, so a copy never writes over anything.
- The directory is the owner's alone (`0700`), and so are the files with secrets (`0600`). Its `.gitignore` keeps everything out of Git.
- `copy.json`, written first, marks the directory as a copy. Discarding a copy removes only a copy's files, and only in a directory with that marker.
- Errors and the commands' output name containers, volumes, ports and ids. They never print a password or a key. Programs in the container get the password through the environment, not the command line.

The copy isn't encrypted and stays on the machine that made it. Encrypting copies and keeping them on another machine, with keys kept apart, is still to do.

## Restoring

Restoring reads only the copy. It never opens the original's directory or connects to its server. Its steps are:

1. Check the copy. Refuse it before making anything if `backup.json` or a file is missing, if a file's size or checksum differs from `backup.json`, if the server key isn't the installation's, or if the installation isn't one of the proof's (`alpha` or `beta`).
2. Mark a new proof root. The directory must not exist yet.
3. Start a new server from the pinned image, with its own container, volume and local port, named after the new root's id. Write the secrets next to it.
4. Restore the dump with `pg_restore --exit-on-error --single-transaction --no-privileges`.
5. Create the application role and its grants as `prepare` does.
6. Compare the identity, the migrations and each table's rows and digest with `backup.json`.
7. Apply the migrations this code has and the copy doesn't, as `prepare` does. A copy with a migration this code doesn't know is refused.
8. Start the installation as its server would, with the application's credentials. Startup fails closed, as described in [Startup fails closed](postgres-proof.md#startup-fails-closed).
9. Write `installation.json`. Only from this step on can the installation be loaded and opened.

If any step fails, the restoration removes the container, the volume, the secrets and the new root, and reports what failed. No usable installation is left.

The restored installation has the original's id and server key. People's keys still open their sessions. A person whose access was revoked after the snapshot could regain access. The proof neither invalidates recovered sessions and keys nor checks for later revocations against an independent record. Use only disposable installations and trusted copies.

## Commands

Run this example from the repository root with Node.js 24 and Docker after `npm ci`. It creates two disposable installations in a fresh temporary directory, copies one, removes both originals and restores from the copy alone. The subshell keeps the temporary paths separate from any existing `POSTGRES_PROOF_ROOT`.

```sh
(
  set -eu
  work=$(mktemp -d)
  echo "Temporary directory: $work"
  export POSTGRES_PROOF_ROOT="$work/source"
  npx -y tsx@4.23.16 scripts/postgres-proof.ts prepare
  npx -y tsx@4.23.16 scripts/postgres-restore.ts backup alpha "$work/copy"
  npx -y tsx@4.23.16 scripts/postgres-proof.ts clean
  npx -y tsx@4.23.16 scripts/postgres-restore.ts restore "$work/copy" "$work/restored"
  npx -y tsx@4.23.16 scripts/postgres-restore.ts check "$work/restored"
  POSTGRES_PROOF_ROOT="$work/restored" npx -y tsx@4.23.16 scripts/postgres-proof.ts clean
  npx -y tsx@4.23.16 scripts/postgres-restore.ts discard "$work/copy"
  rmdir "$work"
)
```

If a command fails, use the printed directory to locate the test files. Run `clean` with `POSTGRES_PROOF_ROOT` set to each remaining proof root and `discard` on the copy. Keep copies and restored installations outside Git.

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

The server reported PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5). The image, pinned by digest, is the one in the [proof's Version section](postgres-proof.md#version).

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
- People, channel members, keys, messages with their order, unread counts and reads match those from before the copy.
- With their old keys, on new connections, Ana, Tito and Bia sign in again. Duda's key is reported as a removed person's. Each person's opening matches the one from before the copy.
- Ana reads the closed channel. Tito, who was never in it, and Bia, who was taken out, get nothing of it and can't write or mark it read there. Only the owner reads what the channel held before the first invite.
- After the restoration, a new message is written with the next order number, counts as unread for the owner and clears when the owner reads. Only the people of the channel hear of it.
- The original, started again, has the message sent during the copy and nothing written after the restoration. The other installation's tables are unchanged, and `verify` still passes.
- A missing `backup.json`, a missing secrets file and a dump cut short are refused before anything is made. A dump that was cut short before its checksum was taken is refused by `pg_restore`. A table that differs from `backup.json` fails the check. In both cases the restoration removes its container, volume and root, and no installation can be loaded. The error names no secret.
- A restoration never goes to a directory that exists, including the original's root.
- Cleaning the restored root removes one container and one volume. The original and the other installation still pass `verify`.

## Continuous integration

The **PostgreSQL proof** workflow runs `npx vitest run test/postgres-*.test.ts --maxWorkers=2` with `POSTGRES_PROOF=1`, which includes these tests. It runs when the restore script or its helper changes, as well as on the paths the proof already watches.
