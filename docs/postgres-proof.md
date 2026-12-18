# PostgreSQL proof: two isolated installations

This proof prepares two installations, `alpha` and `beta`, on disposable PostgreSQL servers. Each installation reads only its own data. The proof checks that before and after both servers restart. It is the base for moving an installation's storage from SQLite to PostgreSQL. Nothing in the app uses it yet: SQLite installations work as before, and normal use needs no PostgreSQL server.

## Version

The proof uses **PostgreSQL 18.7**, from the official image pinned by digest:

```text
postgres:18.7-trixie@sha256:768da55bc59463b98ff61568830df30af8bd092a37cd58b96de65ce3ceb8b2a1
```

Each installation's own server runs the same image. PostgreSQL 19.0 is available but brand new, while the 18 series already has seven fix releases. `verify` fails if a server reports another version.

To move to another version, change `POSTGRES_VERSION` and `POSTGRES_IMAGE` in `test/helpers/postgres-proof.ts`, update this page and run the proof again.

## Requirements

- Node.js 24 and `npm ci` at the repository root.
- A running Docker engine. The proof uses the engine selected by your Docker environment, such as `DOCKER_CONTEXT` or `DOCKER_HOST`.

The proof installs nothing on the machine. It needs no credentials from outside: it generates its own and keeps them in its directory.

## Commands

```sh
npx -y tsx@4.23.16 scripts/postgres-proof.ts prepare   # create both installations, or resume them
npx -y tsx@4.23.16 scripts/postgres-proof.ts verify    # start each installation and check isolation
npx -y tsx@4.23.16 scripts/postgres-proof.ts restart   # restart both servers, then verify
npx -y tsx@4.23.16 scripts/postgres-proof.ts clean     # remove only what the proof created
```

The proof lives in `.postgres-proof/` at the repository root. Set `POSTGRES_PROOF_ROOT` to use another directory. That directory must be new or empty. Its `.gitignore` keeps the keys and passwords out of Git.

Running `prepare` again resumes the proof. It starts stopped servers and applies missing migrations. It keeps each installation's identity, keys, credentials and data.

The integration tests start their own proof in a temporary directory:

```sh
POSTGRES_PROOF=1 npx vitest run test/postgres-migrations.test.ts test/postgres-installation.test.ts test/postgres-proof.test.ts test/postgres-invites.test.ts
```

Without `POSTGRES_PROOF=1`, only the tests that need no Docker run. The core test suite runs them that way.

## What each installation has

| Resource | Where |
| --- | --- |
| PostgreSQL server | Container `postgres-proof-<proof id>-<name>`, published on `127.0.0.1` only |
| Data directory | Docker volume `postgres-proof-<proof id>-<name>-data` |
| Database | `chat` |
| Migration credentials | The image's `postgres` superuser, with its own password |
| Application credentials | Role `chat_app`, with its own password. It can read and write rows. It cannot change the schema, the installation identity or the migration record. |
| Identity and server key | `<root>/<name>/installation.json`, with the installation id and port, and `<root>/<name>/secrets.json`, readable by the owner only |

The proof id comes from `<root>/proof.json`. Container and volume names come from that id, not from other files.

Both installations use the same fictitious ids, such as `person-owner` and `message-welcome`. Their content differs: `person-owner` is "Owner of Alpha" in one installation and "Owner of Beta" in the other.

## Schema and migrations

Migrations are SQL files in `db/migrations/`, named `0001_name.sql`, `0002_name.sql` and so on. `src/core/postgres/migrations.ts` applies the missing files in order, in one transaction. An advisory lock stops two processes from migrating the same database at once. `meta.schema_migrations` records each applied file and its checksum. If an applied file changes, migrations and startup fail. Add a new migration instead.

`0001_initial_schema.sql` creates the pilot tables:

- the installation identity;
- people, their access keys, invites and preferences;
- the activity log;
- conversations and their people, messages and read state;
- routines.

Ids are the same text ids as in the SQLite store. Times are milliseconds since the epoch, as in SQLite.

## Startup fails closed

`openInstallation` in `src/core/postgres/installation.ts` starts an installation with its application credentials. Startup stops with a `PostgresStartupError` in these cases:

| `reason` | Cause |
| --- | --- |
| `connection` | The server cannot be reached or rejects the credentials. |
| `schema` | The database has no schema yet, misses migrations, has a migration this code does not know or has a changed migration. |
| `identity` | The database belongs to another installation, has no identity or was set up with another server key. |

The proof never falls back to SQLite. Writing to SQLite would leave two histories that diverge.

## What `verify` checks

For each installation, `verify`:

1. Starts it as its server would, with the checks above.
2. Checks the PostgreSQL version.
3. Reads the shared ids and checks that it gets its own people and messages.

Across both installations, `verify` checks that ids, server keys, passwords, volumes and home directories differ. The integration tests also check that:

- the application role cannot change the schema or the identity;
- one installation's credentials fail on the other's server;
- an installation refuses another installation's database;
- data survives running `prepare` again and restarting both servers;
- a stopped server prevents startup, while the other installation keeps working.

## Accepting an invite

`PostgresPeople` in `src/core/postgres/people.ts` makes, takes back and accepts invites with the rules and answers of `People` in `src/core/people.ts`, made asynchronous. `answerServer` in `src/core/postgres/server-messages.ts` answers the web server's `auth`, `invite-info` and `join` requests with the replies the server already reads from the SQLite core. The requests and replies are unchanged. Two small functions were moved out of the server's code into `src/server/people.ts`, so the tests use the same code as the server: `joinRequest` builds the request `/join` sends, and `signinOf` reads a sign-in's answer for `Signins`. The web server still runs on SQLite, and nothing starts it on PostgreSQL.

Accepting an invite is one transaction:

1. Lock the invite's row, if it is unused, not taken back and within its week.
2. Check the name under a transaction lock that every join takes, so two invites never give the same name.
3. Write the person with their preferences, mark the invite used, write the person's key (its hash only) and the `person.joined` activity entry.
4. Commit. Only then is the `notify` listener told who joined. It never hears a key, a code or a hash.

A second join of the same code waits on the row lock, then finds the invite spent. A failure at any step rolls everything back: the invite stays good for another try. An invite from another installation is not found: each installation has its own database.

The history limit is the creation time of the installation's first invite. Taking an invite back marks it instead of deleting it, so the first invite stays the first. `PostgresPeople.snapshot`, built by `openingFor` in `src/core/postgres/opening.ts`, returns who the person is, the people, and the conversations and messages they may read. It applies the SQLite rules: a closed channel is only for its people, whatever their role, a DM is only for its person, and channel messages from before the limit are only for the owner. It does not page and has no unread counts yet.

An opening reads everything in one read-only `REPEATABLE READ` transaction on one connection, so all of its queries see the database as it was at the first one. It takes only the person's id from the caller. Their role and access come from that same snapshot, and a person who was removed, or was never there, gets an error and no data. If someone is taken out of a closed channel while an opening runs, that opening shows the channel as it was before. It brings nothing said there afterwards, and the next opening leaves the channel out.

The new person sees the chat the way whoever invited them does, Leve or Completo, as on SQLite. The inviter's mode still counts after they were removed. Their name and id go into the welcome and the invite's page only while they are still here. On SQLite the owner's mode is an installation setting that wins over the owner's preferences. This proof has no settings store, so the owner's mode is kept in the owner's preferences, like anyone else's. An installation that has the setting passes it as `ownerViewMode` to `PostgresPeople`, and it then wins over the owner's preferences, as on SQLite.

Not supported yet: an invite that brings a removed person back, or one that limits what the person sees. `createInvite` refuses both instead of making an invite that sees everything.

`test/postgres-invites.test.ts` checks, through the server's requests:

- the invite, the person, the preferences, the key and the activity entry are written together, and the listener hears of the join after the commit;
- of two joins of one invite at once, from independent connections, only one succeeds;
- of two joins with different invites and the same name at once, only one gets the name, and the other invite stays good;
- revoked and expired invites and another installation's invite are refused, and nothing is written;
- a simulated failure in the middle of a join leaves the invite good, with no person, key, activity entry or event, and a new try works;
- after the PostgreSQL server restarts, the key signs the person in again on new connections, through a new `Signins`, as a web server started again would. No HTTP server runs in the tests;
- the new person's role, conversations and messages match what the SQLite core shows for the same scenario, and the closed channel stays out of reach until they are added to it;
- an opening that waits on the messages table while the person is taken out of a closed channel, and something is said there, brings none of it, and the next opening leaves the channel out;
- an opening takes the role from the database, not from the caller, and a removed person gets no data;
- the invite's page and the new person's preferences carry the Leve view of an owner and of an admin removed before the join, and name only an inviter still here, as the SQLite core does. The owner's setting, when passed, wins over the owner's preferences.

## Cleaning up

`clean` removes only:

- containers and volumes that carry the proof's label and name prefix;
- files the proof wrote.

If the directory has other files, `clean` keeps them and keeps the directory. Before changing a container, the proof checks its labels. `prepare` and `clean` refuse:

- a directory that has files but no valid marker;
- a symbolic link;
- the filesystem root;
- the home directory;
- a directory that contains the current directory.

## Continuous integration

The **PostgreSQL proof** workflow runs this proof on `ubuntu-latest` when the proof, its schema or the dependencies change. It also runs on demand. The workflow prepares the proof, verifies it, prepares and verifies it again, and restarts it. It then runs the integration tests and cleans the proof, even after a failure.
