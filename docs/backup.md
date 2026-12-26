# Back up and restore a company's installation

`npm run backup` copies an [installation](new-client.md) while it runs and encrypts the copy to a key the server doesn't have. `npm run restore` opens it on a Docker host that has nothing of that installation. No key or invite from before opens it, and access taken away after the copy is taken away again. That goes as far as the newest [registry copy](#the-registry-copy) you bring, and [some things are not repeated](#what-is-not-repeated).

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

**5. Watch it.** `status` gives the age of the newest backup and registry copy, here and off the host. It exits with 1 when a backup is missing or older than 24 hours (`--max-hours`), when a registry copy is missing or older than 2 hours, when the newest copy of either is damaged, when no destination off the host is set, and when the newest registry copy lacks the list of who may do what. An unchanged registry is copied again every hour, so 2 hours means that its timer stopped. Have your monitoring run it, and alert when it fails or stops answering. To watch every installation of the host at once, with its server, site and disk, run [`npm run installations`](new-client.md#see-how-they-all-are) instead.

## What a copy holds

| File | |
|---|---|
| `database.dump.age` | The database, from `pg_dump --format=custom`: people, messages, attachments, documents and the wiki. The AI providers' keys and the connectors' sign-ins in it are encrypted under `server.key`, which goes in the other file. The sign-ins of the AI subscriptions are not in it, nor in the other file: someone signs in again after a restore. |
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

The registry doesn't record people removed from the installation or what each person may do. So each copy also has a list of who may do what, read from the database: people, their base roles and whose account is suspended, custom roles, what every member may do, which agents and channels a member sees, teams with their people, managers and grants, who sees and edits each team folder, and which agents are active. If the database is down, the registry is still copied, without that list and with a warning.

**What was taken away after the last registry copy that left the host is lost with the host.** With the timer, that is about 5 minutes. After a loss, compare with what you remember changing.

## Restore

Use a host that [can run an installation](new-client.md#what-you-need), with a checkout as new as the one the copy was made with. If the original still exists, turn it off first and make a last registry copy. Two running copies of one installation would diverge.

Bring the folders from your storage as they were, `acme/backups/…` and `acme/registry/…`, under one folder. Take every registry copy newer than the backup. Then check, without writing anything:

```bash
npm run restore -- acme --from /srv/fetched --key ~/popos-backup.key --dry-run
```

This decrypts and checks every byte. It says which copies it would use, how old they are, and the ports and certificates of this host's proxy. Without `--dry-run` it does it. To keep the key off the new host's disk, pass it on standard input with `--key -`. A key on the command line is refused.

On a host [behind Cloudflare's tunnel](new-client.md#behind-cloudflares-tunnel), write `<root>/_proxy/settings.env` before the restore. The dry run names the tunnel when it found it there. The restore ends by saying what to publish in it.

It then:

1. makes the volumes and the files with the same id and `server.key`, and [settings written anew](#what-it-takes-from-the-copys-settings);
2. makes the roles, restores the dump in one transaction, and compares every table with the copy;
3. applies the migrations this version adds, and [takes away again](#who-gets-in-afterwards) what was taken away since;
4. says what it took away, and keeps that in `<root>/acme/restore-report.txt`;
5. makes the [network between the server and the proxy](new-client.md#https), starts both, and checks health and HTTPS.

Point the domain at the new host, or publish it in the new host's tunnel. If HTTPS isn't ready by the end, the data is already restored: run `npm run new-client -- acme` once the DNS is right. `--domain` restores to another address.

If it fails or is interrupted before step 5, it removes what it made. If it was killed, run it again: it clears up first, and `new-client` refuses until then. After step 5 begins, finish with `new-client`. It shows the report again on every run, until you delete the file.

Then set up backups on the new host. The copy doesn't bring them.

### What it takes from the copy's settings

Compose reads `settings.env`, so nothing there is used as the copy wrote it. The domain, the TLS mode, the limits, the language and the time zone are read, checked and written to a new file. A value that isn't one of those is replaced by the usual one, with a warning. The paths are this host's.

From `server.env` it takes `TUCANO_OPENAI_API_KEY` and `TUCANO_OPENAI_MODEL`. It names any other setting it finds, for you to add by hand if it is yours. That includes the `TUCANO_SMTP_*` settings. No one's sign-in address comes back either: each person confirms theirs again after coming in with a link. Nor does the [company's sign-in](server.md#signing-in-with-the-companys-account): the owner connects the provider again, and each person links their account. The image is the one given with `--image` or built from this checkout, never the one the copy names. A `--dry-run` shows it.

### Who gets in afterwards

**Read the report before sending any link.** It names who lost what.

No key, session or open invite from before works, not even the owner's. The owner enters first, with a link that works once:

```bash
docker exec popos-acme-server-1 node out/main/server.js pair
```

Then make one for each person, here good for a day. The minutes come first, and the command says whose link it made. Someone who was removed or whose account is suspended can't get one.

```bash
docker exec popos-acme-server-1 node out/main/server.js pair 1440 "Their Name"
```

The [rules of the restore](postgres-restore.md) apply: revocations from the registry are repeated, agents lose their access to the wiki, folders and web pages, skills are archived, routines are paused, AI providers and the web search wait for an administrator to check their keys, connectors wait for a check and no agent has access to them, nobody may use the agents' browsers, no [agents' computer](agent-computers.md) is connected, and pending approvals expire. 
What the list of who may do what no longer has is taken away:

- people removed or purged since the backup are removed or purged again, and admins made members are members;
- people whose account was [suspended](postgres-suspension.md) since the backup are suspended again. Whoever reactivates them in the app hands them their link;
- permissions are cut from custom roles and from what every member may do, and custom roles are taken from people;
- a member who was shown fewer agents and channels sees fewer;
- people who left a [team](postgres-teams.md) are out of it, managers who stopped managing it don't, unless they were made admins, and it no longer gives what was taken from it. A team deleted since is deleted;
- each person's access to each team folder is the lower of the two, whether it came from their name, from everyone or from the folder above. A folder deleted since is closed to members;
- a folder that began to ask for approval asks for it;
- agents archived since are archived.

It never gives what the backup didn't have. Someone promoted, or given a role or a folder after the backup, has to be given it again. An account suspended in the backup and reactivated since stays suspended, and the report names it.

It can take more than it should. Someone who had a permission, an agent or a channel one way in the backup and another way later comes back without it: a permission through a different role, or an agent that was in their own selection and then came from a team. The report names what they still had, for each person, so you can give it back.

A list made by a checkout from before teams can't say whether a team still existed. Every team in the backup is deleted then, and the report says why. A list from before accounts could be suspended can't say who was. Nobody is suspended again then, and the report begins with `CHECK`: suspend them yourself before sending links. Update the checkout that makes the backups together with the servers. A newer checkout copies the list of an older server without trouble.

**Without that list, or with one from before the backup, none of this is repeated.** The restore warns before it starts, and the report begins with `CHECK before letting anyone in`, followed by every kind of access that may be back.

### What is not repeated

- Documents, messages, wiki pages and [what agents keep](postgres-agent-memories.md) deleted after the backup are back. Delete them again.
- A document moved to a narrower folder after the backup is in the folder it was in, and whoever sees that folder sees it. Move it again before sending links.
- Cards of a [team's board](postgres-team-board.md) and their comments deleted after the backup are back too, and a comment changed since has its earlier words. Delete them again.
- The [allowed destinations](postgres-destinations.md) are the ones of the copy. A domain taken out after the backup is allowed again: check the list before you check the connectors.
- A closed channel handed to someone who joined it after the backup is with its earlier keeper again, if they are still in it: the restore lets nobody into a channel. Hand it on again.
- Channels closed with everyone still in them, and closed channels handed on, before the server had this version. The registry didn't record those yet.
- Any change made after the last registry copy that left the host.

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

A registry that is older than the backup, or that comes without the list of who may do what, is used with a warning.

## What it does not protect against

- **A forged copy.** Encryption hides the content and does not say who wrote it. Anyone with the public key and write access to your storage can make a copy that opens. The original server has both, so whoever took it over can write one. The restore writes the host's own files from checked values, so such a copy can't choose the image or a folder to mount. It still decides everything inside: the people, their roles, the content, and SQL that runs as the database's superuser. That superuser runs programs in its container, which holds the restored data and has a network with only the server on it. A flaw in Docker or the kernel would let it further.

  After a break-in, restore a backup from before it with `--backup`, take the registry copies from before it too, and change what the original held, such as the OpenAI key and the connectors' tokens. For that you need storage where the server can add files and not replace or delete them, and the times recorded by the storage. The time in a copy's name is written by whoever made the copy.
- **An old set of copies passed off as the newest.** A restore sees only what you give it. It says how old the registry is, so read that line.
- **Whoever controls the server now.** They can read the running installation. They can't read old copies of what was since deleted.
- **Losing the private key.**

Continuous archiving, to lose minutes instead of hours, is not here.

## Test it

The unit tests run with the general suite. The Docker test makes an installation, copies it while people write, destroys it and restores it on a clean root with another proxy. "Off the host" is a folder. It checks that messages, files, documents, the wiki and people come back, that people removed or suspended later stay out with the same device, that a role, a member permission, a folder and an agent cut later stay cut, that a forged copy gives the host only checked values, and each refusal above. Then it restores once more on a host behind the tunnel, with a request like the ones `cloudflared` makes and no Cloudflare. It removes what it made.

```bash
NEW_CLIENT_PROOF=1 npx vitest run test/backup-docker.test.ts
```

On 22 December 2026, on a Mac with Docker in Colima, the restore took 10.6 seconds for a 0.2 MB copy, with the image already built. That shows that the steps work. It doesn't show that a real company's data is back within 2 hours: that needs a real server, a real amount of data, and the time to download the copy, build the image and change the DNS.
