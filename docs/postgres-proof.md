# PostgreSQL proof: two isolated installations

This proof prepares two installations, `alpha` and `beta`, on disposable PostgreSQL servers. Each installation reads only its own data. The proof checks that before and after both servers restart. The server requires a PostgreSQL database per installation. The proof uses disposable installations only. CI disables Node's SQLite module throughout this job.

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

Preparing fails with "Docker isn't forwarding the port" when PostgreSQL runs in its container but `127.0.0.1` refuses connections. On a Mac, that is Docker's virtual machine, not the proof. Restart that machine, or select another engine. A remote engine fails the same way, because its ports are open on the other host.

The proof installs nothing on the machine. It needs no credentials from outside: it generates its own and keeps them in its directory.

## Commands

```sh
npx -y tsx@4.23.16 scripts/postgres-proof.ts prepare   # create both installations, or resume them
npx -y tsx@4.23.16 scripts/postgres-proof.ts verify    # start each installation and check isolation
npx -y tsx@4.23.16 scripts/postgres-proof.ts restart   # restart both servers, then verify
npx -y tsx@4.23.16 scripts/postgres-proof.ts clean     # remove only what the proof created
```

The proof lives in `.postgres-proof/` at the repository root. Set `POSTGRES_PROOF_ROOT` to use another directory. That directory must be new or empty. Its `.gitignore` keeps the keys and passwords out of Git.

Each installation's revocation registry lives outside the root, in `<root>-revocations/`. Set `POSTGRES_PROOF_REVOCATIONS` to use another directory. It must not be the root, inside it or hold it. [Restoring an installation](postgres-restore.md#the-revocation-registry) describes the registry.

Running `prepare` again resumes the proof. It starts stopped servers and applies missing migrations. It keeps each installation's identity, keys, credentials, revocation registry and data. If the database already names a registry and its file is missing, `prepare` fails and doesn't start a new one.

The integration tests start their own proof in a temporary directory:

```sh
NODE_OPTIONS=--no-experimental-sqlite POSTGRES_PROOF=1 npx vitest run test/postgres-*.test.ts test/postgres-*.test.tsx test/server-postgres-mode.test.ts --maxWorkers=2
```

These disposable servers run with `fsync=off`: they don't wait for the disk, so they lose data if the machine loses power. A server that is stopped or killed keeps everything it committed. An installation's own server never runs this way. In CI, three machines share these tests by how long each file takes ([`test/shard-weights.json`](../test/shard-weights.json)).

Each test file removes its proof when it ends. A run that is killed, or whose setup fails, can leave it behind, so the next proof removes the servers and volumes of test processes that have ended. It finds them by the `postgres-proof.run` label, which holds the process id, the system it runs on (on Linux, also its process namespace) and the host name. It never removes a proof made with the commands above, one from a test that is still running, or one from another host or system, such as WSL beside Windows. A proof left by a killed test keeps that label if you go on with it from the command line, so the next proof can still remove it.

Without `POSTGRES_PROOF=1`, only the tests that need no Docker run. The general test suite runs them that way. Add `POSTGRES_WEB_OPENING=1` to run the optional [browser measurements](postgres-opening.md).

The workflow also runs the WhatsApp policy, protocol, media and panel tests with SQLite disabled. To check those rules and their imports without Docker or a phone:

```sh
NODE_OPTIONS=--no-experimental-sqlite npx --no-install vitest run test/whatsapp-rules.test.ts test/whatsapp-agent-ui.test.tsx test/people-jobs-boundary.test.ts
```

The general suite still exercises the reference service with its local store. Run the [separate device proof](postgres-whatsapp.md#verification-without-a-phone) to test the Go helper against PostgreSQL.

### Reference behavior

The channel, invite and web chat scenarios use the normalized results of the original core at `74f631e6`. Only PostgreSQL runs during these tests. The fixtures in `test/fixtures/postgres-channels/` keep the events and refusals for each client, including reconnection. The invite scenarios use `test/fixtures/postgres-invites/openings.json` for the two views of the invitation. The remaining short expectations, including the unread counts over HTTP and SSE, live beside the assertions. All scenarios use fictional data.

One recorded behavior differs on purpose. When someone marked a conversation read, the original core sent the conversation to every reader, each with their own unchanged unread count. The fixtures leave those events out for everyone but the reader, so comparing them with the historical core shows that difference and no other.

[Compare the recorded views with the historical core](postgres-reference.md) to verify their origin. When a behavior changes, review the expected events and access checks alongside the code. Never refresh the reference by copying the output of the implementation under test.

## What each installation has

| Resource | Where |
| --- | --- |
| PostgreSQL server | Container `postgres-proof-<proof id>-<name>`, published on `127.0.0.1` only |
| Data directory | Docker volume `postgres-proof-<proof id>-<name>-data` |
| Database | `chat` |
| Migration credentials | The image's `postgres` superuser, with its own password |
| Application credentials | Role `chat_app`, with its own password. It can read and write rows. It cannot change the schema, the installation identity or the migration record. |
| Identity and server key | `<root>/<name>/installation.json`, with the installation id and port, and `<root>/<name>/secrets.json`, readable by the owner only |
| Revocation registry | `<registries>/<installation id>.revocations.jsonl`, outside the root and readable by the owner only. The database keeps the registry's id in `meta.revocation_registry`. |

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

`0002_message_order_and_unread.sql` adds what talking in a conversation needs:

- `messages.seq`, an identity column. Messages written in the same millisecond keep the order they were written in, as SQLite's `rowid` keeps it. Rows already there are numbered in the order the table holds them.
- the `unread` table: a row for each message a person has not read, as in SQLite.

`0003_opening_pages.sql` adds the indexes that [the chat opening](postgres-opening.md) uses to page each conversation.

`0004_channel_revocations.sql` adds what [restoring a copy](postgres-restore.md) needs to take away access removed after the copy:

- `meta.revocation_registry`: one row with the id of the installation's revocation registry. `prepare` writes it once with the migration credentials. The application role can only read it.
- `channel_revocations`: the id of each change that took people out of a channel. The change writes this row in its own transaction.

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

`PostgresPeople` in `src/core/postgres/people.ts` delegates issuing and revoking invites to [PostgresAdministration](postgres-administration.md). It accepts valid codes and stores the [member's access](postgres-member-access.md). `answerServer` in `src/core/postgres/server-messages.ts` answers the web server's `auth`, `invite-info` and `join` requests. The tests use the server's `joinRequest` and `signinOf` helpers.

The server accepts an invite in one transaction.

1. Take the administration lock, then lock the invite row if the code is unused, unrevoked and within its week. Recheck the issuer's permissions and each selected resource.
2. Check the name under a transaction lock that every join takes, so two invites never give the same name.
3. Write the person with their access and preferences, mark the invite used, write the person's key (its hash only) and the `person.joined` activity entry.
4. Commit. Only then is the `notify` listener told who joined. It never hears a key, a code or a hash.

A second join with the same code waits for the first, then finds the invite spent. A failure rolls everything back, leaving the code unused. Each installation has its own database and refuses codes from another installation.

The history limit is the creation time of the installation's first invite. Taking an invite back marks it instead of deleting it, so the first invite stays the first. `PostgresPeople.snapshot`, built by `openingFor` in `src/core/postgres/opening.ts`, returns who the person is, the people, and the conversations and messages they may read. It applies the SQLite rules: a closed channel is only for its people, whatever their role, a DM is only for its person, and channel messages from before the limit are only for the owner. It sends each conversation's first page, as [the chat opening](postgres-opening.md) describes. Each conversation carries the person's unread count, read in one query for all of them.

An opening reads everything in one read-only `REPEATABLE READ` transaction on one connection, so all of its queries see the database as it was at the first one. It takes only the person's id from the caller. Their role and access come from that same snapshot, and a person who was removed, or was never there, gets an error and no data. If someone is taken out of a closed channel while an opening runs, that opening shows the channel as it was before. It brings nothing said there afterwards, and the next opening leaves the channel out.

New members inherit the inviter's view mode, Leve or Completo. The invitation page shows the inviter's name and the welcome stores their name and id. An invite from a removed person displays no team information and cannot be accepted. The owner's preferences supply their view mode unless the installation supplies a value through `ownerViewMode` on `PostgresPeople`.

An invite can grant selected agents and open channels. Bringing back a removed person is still unsupported.

`test/postgres-invites.test.ts` checks, through the server's requests:

- the invite, the person, the preferences, the key and the activity entry are written together, and the listener hears of the join after the commit;
- of two joins of one invite at once, from independent connections, only one succeeds;
- of two joins with different invites and the same name at once, only one gets the name, and the other invite stays good;
- revoked and expired invites and another installation's invite are refused, and nothing is written;
- a simulated failure in the middle of a join leaves the invite good, with no person, key, activity entry or event, and a new try works;
- after the PostgreSQL server restarts, the key signs the person in again on new connections, through a new `Signins`, as a web server started again would. No HTTP server runs in the tests;
- the new person's role, conversations and messages match the reference views, and the closed channel stays out of reach until they are added to it;
- an opening that waits on the messages table while the person is taken out of a closed channel, and something is said there, brings none of it, and the next opening leaves the channel out;
- an opening takes the role from the database, not from the caller, and a removed person gets no data;
- the invite page and new member's preferences carry the Leve view of an active owner or admin. A stale invite from a removed admin is refused. The owner's setting, when passed, wins over the owner's preferences.

## Talking in a closed channel

`PostgresChat` in `src/core/postgres/chat.ts` changes who is in a channel, writes messages, marks a conversation read and keeps the conversation each person's page has open. It follows the rules, answers and events of the SQLite core: `setChannelPeople`, `sendMessage`, `markRead` and the page's `viewing` in `src/core/index.ts`, `Runner.send` in `src/core/runs.ts` and `Db.recordActivity` in `src/core/db.ts`. The one exception is who hears of a read: only the reader's pages do. `answerRpc` in `src/core/postgres/server-messages.ts` answers a page's `snapshot`, `olderMessages`, `threadMessages`, `searchMessages`, `setChannelPeople`, `sendMessage` and `markRead` calls with the params, checks and replies of `src/shared/rpc.ts`. It refuses every other method. [Taking someone out of a closed channel](postgres-channel-revocation.md) describes reading back, the pages connected to the chat and what changes for whoever is taken out. The web server still runs on SQLite, and nothing starts it on PostgreSQL.

The rules:

- Only the person who looks after a channel changes a closed one, and only while still in it. That is its maker, or the person it was passed to. An admin outside the channel can't.
- Only the people of a closed channel open it, write there or mark it read, whatever their role. Anyone else gets the SQLite error and no data.
- A blank message writes nothing.
- A reply joins a thread only if its first message is in the same conversation and the writer may read it.

Each change runs as one transaction:

1. Lock the conversation's row. A send therefore waits for a change of people in progress, and sends to one conversation take turns.
2. Read who the caller is and who is in the conversation. Take only the caller's id from outside.
3. Write the message, with an unread row for each other person who reads the conversation and doesn't have it open on a page. The author never gets one. To mark a conversation read, delete the person's unread rows there and note when they read it. Doing it twice gives the same result.
4. If the change takes people out of a channel, write its id to `channel_revocations` and then record it in the installation's revocation registry, on disk, as the last step before the commit. `PostgresChat` can't be built without a registry. If the registry isn't the one the database names, or can't be written, the change is refused and rolled back.
5. Commit. Only then are the events handed to `deliver`, each addressed to one person.

The events follow `People.eventFor`. Each person who reads the conversation gets the message once. When someone's count went up, each of them gets the conversation with their own unread count. Changing the people sends the conversation the same way. Marking read sends it only to the pages of whoever read it, since nobody else's count changed. A person taken out of the channel gets its removal. Nobody else hears anything. A failure before the commit leaves no message, unread row or event. A page that fails to open a conversation doesn't count as having it open.

One server runs each installation. Its `PostgresChat` instance keeps track of open conversations and orders concurrent changes, even when they use different database connections. These guarantees are local to that instance.

- **Changes run in order per conversation.** After a read commits, the server records the open page before the next send checks who should get an unread message. A failed change releases the connection and lets the next change proceed.
- **A page's latest successful request wins.** The server numbers each page request when it arrives, and applies a result only if it is newer than the last one applied. A successful opening, a refused opening (a conversation the person can't read) and closing the page all count as results. A refused opening and closing both clear what is open, and closing takes effect at once. An opening that fails in the database leaves the page as it was. A delayed response therefore can't replace a newer result, and a later failure can't undo an earlier success, whichever finishes first. The server keeps this state only while a person has an opening in progress.
- **Events follow commit order.** A call returns after commit once it has queued its events. The server releases the database connection before calling `deliver`. A slow listener delays later batches in that conversation only. Writes and deliveries in other conversations can proceed.

A listener may call the chat again. The server queues the resulting events behind the current batch. If the listener fails, the server continues with the next batch without retrying the failed one. Tests can await `idle()` to let all pending changes and deliveries finish. A listener must never await `idle()` because it would wait for itself.

`test/postgres-closed-channel.test.ts` runs the reference scenario on PostgreSQL. It connects with the application's credentials and uses the migration credentials only for fixtures and checks. The test compares the following results with the reference fixture.

- answer to each call. Before being added, a member can't write there, mark it read or join it. A third person who was never added can't either, and the member can't add them. The channel's id, name and messages stay out of their openings.
- events for each person. The third person gets nothing about the channel.
- unread counts. They cover messages in both directions, marking read twice and a page that keeps the channel open.
- history and counts after reconnecting. On PostgreSQL the server restarts first. The check includes five messages sent in the same millisecond, kept in the order they were sent.

The PostgreSQL tests also check the following behavior.

- A message is written once and its events follow the commit. Two simultaneous sends on independent connections each count once.
- A failed send, read or page opening rolls back without emitting events.
- A removed person, a malformed call or an unsupported method cannot write data.
- When an opening commits, a subsequent send sees the page open even if the database response was delayed. Closing the page while it opens leaves it closed.
- A successful opening stays in place when a later one fails, whether the later one fails before the first finishes or after it. An earlier opening that answers after a later successful one doesn't replace it, and a refused opening clears the page.
- If two people mark the conversation read at once, both pages end up with the counts stored in the database.
- A slow listener preserves the order of sends, reads and membership changes while another channel continues to receive events. A listener can also update its own conversation or reject a batch without blocking later deliveries.

To reproduce the races, the tests hold a row lock, pause an event listener or delay the response to a successful `COMMIT` in a test wrapper around the connection pool.

Not supported yet, and refused or left out rather than guessed:

- agents, mentions, pictures and files;
- routines, set-aside channels and conversations between two people;
- the inbox.

On SQLite, `sendMessage` answers before the message is written, and a later failure is only logged. On PostgreSQL it answers after the commit, and a failure rejects the call.

## Cleaning up

`clean` removes only:

- containers and volumes that carry the proof's label and name prefix;
- files the proof wrote.

If the directory has other files, `clean` keeps them and keeps the directory. `clean` also keeps the revocation registries, since a copy may still need them. Remove them only after you discard every copy of the installation. Before changing a container, the proof checks its labels. `prepare` and `clean` refuse:

- a directory that has files but no valid marker;
- a symbolic link;
- the filesystem root;
- the home directory;
- a directory that contains the current directory.

## Continuous integration

The **PostgreSQL proof** workflow runs this proof on `ubuntu-latest` when the proof, its schema or the dependencies change. It also runs on demand. The workflow prepares the proof, verifies it, prepares and verifies it again, and restarts it. It then runs the integration tests, including the closed channel contract, and cleans the proof, even after a failure. A pull request that changes only the code of the phone apps doesn't run it: the **Phone proof** workflow (`.github/workflows/phone-proof.yml`) runs the tests that use those apps, on one machine.

When a browser test fails, its log lists the requests its pages lost, with the time since the test began: which page it was, the method, the path, the call of the app and the browser's error. It then says what each page still open showed: the opening screen, when the app never started, or its headings and notices. The desktop app's tests list them too. What was lost in `beforeAll` isn't listed. The log is public, so only the paths that `test/helpers/lost-requests.ts` knows are shown. Of the others, and of addresses on another site, the log says only the kind. A new path of the server that says nothing about anyone can join that list. Of a page, only words of the app's own catalog are shown, and anything else is "…".
