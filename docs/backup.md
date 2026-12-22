# Back up and restore a company's installation

`npm run backup` copies an [installation](new-client.md) while it runs and encrypts the copy to a key the server doesn't have. `npm run restore` opens it on a Docker host that has nothing of that installation. Nobody gets back in with a key, an invite or an access that was taken away after the copy.

The targets are to lose at most 24 hours and to be back within 2 hours. The commands are tested with a small, made-up installation. [What was measured](#test-it) says how far that goes.

## Set it up

**1. Make the key, on your own machine.** Never on the server: a server that has it can read its own backups. The command refuses on a machine with installations.

```bash
npm run backup -- key ~/popos-backup.key
```

It prints the public key, which starts with `age1`. Keep the file in a password manager and in one other place. Without it, no copy can be opened by anyone.

**2. Say where copies go, on the server.** The folder must exist, outside Git and outside the installations.

```bash
npm run backup -- setup acme --recipient age1... --dir /srv/popos-backups --send /usr/local/bin/send-copy
npm run backup -- run acme
npm run backup -- status acme
```

Repeat `--recipient` to let a second key open the copies. The settings go to `<root>/acme/backup.env`, which holds no secrets.

**3. Send them off the host.** `--send` is a program of yours, so any storage works. It is called with two arguments: the folder of one copy, and the name to give it there, such as `acme/backups/20260131T030000000Z`. It must exit with 0 only once the whole folder has arrived. With [rclone](https://rclone.org/commands/rclone_copy/), for example:

```sh
#!/bin/sh
exec rclone copy --immutable "$1" "remote:popos/$2"
```

Give the server a credential that can add files and not delete or change them, if your storage has one. Then someone who takes the server can't destroy the copies. Nothing here deletes from the storage, so set how long it keeps them there.

Without `--send` every run warns that the copies are only on this host, and `status` fails.

**4. Schedule it.** Copy the four files in [`deploy/systemd`](../deploy/systemd) to `/etc/systemd/system`. Set `User` and `WorkingDirectory` in both services: the user who runs `new-client`, and the checkout it runs from.

```bash
systemctl daemon-reload
systemctl enable --now popos-backup@acme.timer popos-registry@acme.timer
```

The backup runs twice a day, so one failed run still leaves a copy less than 24 hours old. The [registry copy](#the-registry-copy) runs every 5 minutes.

**5. Watch it.** `status` gives the age of the newest backup and registry copy, here and off the host. It exits with 1 when any is missing or older than 24 hours (`--max-hours`). Have your monitoring run it, and alert when it fails or stops answering.

## What a copy holds

| File | |
|---|---|
| `database.dump.age` | The database, from `pg_dump --format=custom`: people, messages, attachments, documents and the wiki. |
| `installation.json.age` | `installation.env`, `postgres-password`, `settings.env`, `server.env`, `server.key`, the brand, and what the database should hold after a restore: its identity, migrations, and the number of rows and a digest of each table. |
| `index.json` | Not encrypted. The slug, the installation id, the time, how far the revocation registry went, and the size and SHA-256 of the other files. |

The copy leaves out:

- the keys of linked WhatsApp numbers (the `wa_*` schemas), so they are linked again after a restore;
- `owner.key` and `pair-codes.json`, which would let someone in;
- the proxy's certificates, which a new host gets for itself;
- `backup.env` and files in the brand folder that the server doesn't read.

The files are in the [age](https://age-encryption.org) format. The commands download age 1.4.0 from its release, check it against a digest fixed in `ops/age.ts`, and keep it in `~/.cache/popos`. You can open a copy without this repository:

```bash
age -d -i ~/popos-backup.key database.dump.age | pg_restore --list
```

`age-keygen` 1.4.0 makes post-quantum keys. Use that version or a newer one, since older ones may not read them.

### One point in time, with the server running

- **The database.** A read-only `REPEATABLE READ` transaction exports its snapshot. `pg_dump --snapshot` and the count and digest of each table read that same snapshot. Whatever commits later is left out whole.
- **`server.key`, `installation.env` and `postgres-password`** are written once, when the installation is made. The key is compared with the fingerprint in the database, and the id with the database's.
- **Settings and brand** change only when an operator changes them. They are read before and after the dump. If they differ, the run fails.
- **The registry** is read after the snapshot. The server writes a revocation there before its change commits, so the registry has every one the snapshot shows.

Attachments and documents are rows in the database, so they need no point of their own.

### What makes a copy good

While the dump is encrypted, the same bytes go to `pg_restore`, which reads them to the end, and its list must have the rows of every table. The encrypted files are read back from disk and compared. Only then does the folder get its name. The dump and the secrets are never written to disk unencrypted.

A run that fails or is interrupted removes what it was making, leaves earlier copies alone, and exits with an error. If it was killed outright, the next run removes what it left, which is encrypted too.

The host can't open the copy it made, so it can't prove that your key does. Only a dry run of a restore does. Do one after the setup and every few months.

### How long they stay

After a new good backup, the ones older than 30 days are deleted (`--keep-days`). The newest 7 always stay, and so does one not yet sent while `--send` is set. A damaged copy is reported and kept.

## The registry copy

The [revocation registry](server.md#the-revocation-registry) says who was taken out of a conversation after a backup. A restore needs the newest one, so it travels apart from the backup and more often. `npm run backup -- registry acme` copies it when it changed or when the last copy is over an hour old.

The registry doesn't record people removed from the installation or admins made members. Each copy also has a list of who may do what, read from the database. If the database is down, the registry is still copied, without that list and with a warning.

**What was taken away after the last registry copy that left the host is lost with the host.** With the timer, that is about 5 minutes. After a loss, compare with what you remember changing.

## Restore

Use a host that [can run an installation](new-client.md#what-you-need), with a checkout as new as the one the copy was made with. If the original still exists, turn it off first and make a last registry copy. Two running copies of one installation would diverge.

Bring the folders from your storage as they were, `acme/backups/…` and `acme/registry/…`, under one folder. Take every registry copy newer than the backup. Then check, without writing anything:

```bash
npm run restore -- acme --from /srv/fetched --key ~/popos-backup.key --dry-run
```

This decrypts and checks every byte. It says which copies it would use and how old they are. Without `--dry-run` it does it. To keep the key off the new host's disk, pass it on standard input with `--key -`. A key on the command line is refused.

It then:

1. makes the volumes and the files with the same id and `server.key`;
2. makes the roles, restores the dump in one transaction, and compares every table with the copy;
3. applies the migrations this version adds, and [takes away again](#who-gets-in-afterwards) what was taken away since;
4. starts the server and the proxy, and checks health and HTTPS.

Point the domain at the new host. If HTTPS isn't ready by the end, the data is already restored: run `npm run new-client -- acme` once the DNS is right. `--domain` restores to another address.

If it fails or is interrupted before step 4, it removes what it made. If it was killed, run it again: it clears up first, and `new-client` refuses until then. After step 4 begins, finish with `new-client`.

Then set up backups on the new host. The copy doesn't bring them.

### Who gets in afterwards

No key, session or open invite from before works, not even the owner's. The owner enters first, with a link that works once:

```bash
docker exec popos-acme-server-1 node out/main/server.js pair
```

Then make one for each person, here good for a day. Someone who was removed can't get one.

```bash
docker exec popos-acme-server-1 node out/main/server.js pair 1440 "Their Name"
```

The [rules of the restore](postgres-restore.md) apply: revocations from the registry are repeated, agents lose their access to the wiki and folders, skills are archived, routines are paused, and pending approvals expire. People removed or purged since the backup are removed or purged again, and admins made members are members.

A custom role or a member's access that changed is not repeated. The command lists those people. Check them before sending their links.

### What it refuses

| | |
|---|---|
| The host has a folder, volume or container of that installation | It never writes over one. |
| No registry copy | People taken out since the backup would be back in. No option skips this. |
| A registry that is behind what any copy there says it had | It is not the newest. Fetch that one. `--registry` adds a second folder to look in. |
| A damaged newest registry copy | It may be the one that matters. |
| A damaged newest backup | It names the one before, and `--backup` accepts losing what came after. |
| Copies of another slug or installation, or files mixed between copies | |
| A wrong key, or a file that was cut or changed | |
| A copy with migrations this checkout doesn't have | Use a newer checkout. |

A registry that is older than the backup, or that comes without the list of people, is used with a warning.

## What it does not protect against

- **A forged copy.** Encryption hides the content and does not say who wrote it. Anyone with the public key and write access to your storage can make a copy that opens. The restore runs the dump as the database's superuser, inside its container. Limit who can write to the storage.
- **An old set of copies passed off as the newest.** A restore sees only what you give it. It says how old the registry is, so read that line.
- **Whoever controls the server now.** They can read the running installation. They can't read old copies of what was since deleted.
- **Losing the private key.**

Continuous archiving, to lose minutes instead of hours, is not here.

## Test it

The unit tests run with the general suite. The Docker test makes an installation, copies it while people write, destroys it and restores it on a clean root with another proxy. "Off the host" is a folder. It checks that messages, files, documents, the wiki and people come back, that people removed later stay out with the same device, and each refusal above. It removes what it made.

```bash
NEW_CLIENT_PROOF=1 npx vitest run test/backup-docker.test.ts
```

On 22 December 2026, on a Mac with Docker in Colima, the restore took 10.6 seconds for a 0.2 MB copy, with the image already built. That shows that the steps work. It doesn't show that a real company's data is back within 2 hours: that needs a real server, a real amount of data, and the time to download the copy, build the image and change the DNS.
