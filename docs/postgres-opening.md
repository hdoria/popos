# Chat opening on PostgreSQL

When a page opens the chat, `openingFor` in `src/core/postgres/opening.ts` returns what the person may read: who they are, the people, their conversations with unread counts, and each conversation's first page of messages. It sends the same 8 statements whatever the number of conversations. This page describes what the opening reads, how it was compared with the SQLite core on the same data, and what was measured.

The web server still runs on SQLite. Nothing here changes it.

## Run it

Use Node.js 24 from the repository root, after `npm ci`, with a running Docker engine. The test starts its own disposable PostgreSQL servers, as [the PostgreSQL proof](postgres-proof.md) does, and removes them at the end.

```sh
# Compare every person's opening with SQLite at 100 and 1,000 conversations, and check the query count
POSTGRES_PROOF=1 npx vitest run test/postgres-opening.test.ts

# Measure both stores: 20 samples after 5 warm-up openings per person and store
node scripts/postgres-opening.mjs
```

The script takes optional arguments: `node scripts/postgres-opening.mjs [samples] [warm-up] [conversations...]`. It prints the environment, the preparation times, a results table and the statements of a PostgreSQL opening. In the PostgreSQL proof workflow, the test runs with 1 warm-up opening and 3 samples. It asserts the query count and never asserts a time limit.

## What an opening reads

All statements run in one read-only `REPEATABLE READ` transaction on one connection, so the opening sees the database as it was at its first query.

1. `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`.
2. The people, including removed ones. The person's role and access come from here, never from the caller. A conversation between 2 people is named after the other person, as on SQLite.
3. The history limit, once: the creation time of the installation's first invite.
4. The conversations with their people. The opening keeps the ones the person may read, with the SQLite rules (`sees`). Messages are read only for these conversations.
5. For each kept conversation, in one statement: when something was last said there, where its first page ends and whether older messages exist.
6. The messages of the first pages, in one statement.
7. The unread counts, in one statement.
8. `COMMIT`.

The first page follows `Db.openingMessages` in `src/core/db.ts`, with the page size of `snapshot` in `src/core/index.ts` (100):

- The newest 100 messages outside threads, plus every message in the same millisecond as the oldest of them. The next page starts strictly before that millisecond, so a tie never splits across pages.
- The threads of the conversation's newest 100 replies, each with all its replies, wherever the thread started. An old message with a recent reply comes back with its thread.
- Every routine request, with the first reply from the routine's agent after it, each with its replies.
- `since`, per conversation with older messages outside threads: the time of the page's oldest message.

Messages written in the same millisecond keep the order they were written in (`seq`, as SQLite keeps `rowid`).

Access is applied inside the statements:

- A message reaches the opening only as a root picked in its own conversation, or as a reply in the same conversation as its root. A reply in an open channel whose thread id names a message in a closed channel brings only the reply.
- Before the history limit, a channel's messages are the owner's. For anyone else the statement returns such a message as its conversation only, with no id, author, text, time or thread. The opening puts one line in its place, as SQLite does.

The migration `0003_opening_pages.sql` adds partial indexes for the timeline outside threads, the newest replies, the replies of a thread and routine requests. The planner uses them when they are selective. At 1,000 conversations most messages belong to an opening, so it reads the table directly for the final statement.

## How it was compared with SQLite

`test/postgres-opening.test.ts` uses the data of the [chat opening baseline on SQLite](chat-baseline.md). The real SQLite core builds the install with 4 people (owner, admin, member and peer). It has 2 agents, closed channels, a conversation between the member and the peer, DMs with an agent, a routine and the history around the first invite. `fillConversations` in `test/helpers/chat-baseline.ts` grows the install to 100 conversations and then to 1,000. The baseline measurement uses the same function.

At each size, `copyInstall` in `test/helpers/postgres-opening.ts` copies the SQLite tables an opening reads into PostgreSQL with the migration credentials. It keeps every id and time, and inserts messages in `rowid` order. SQLite notes its history limit when the first invite is made, so the copy gives the first invite that time. The test checks that both limits are equal. The opening then runs with the application credentials.

For each of the 4 people, the test compares the SQLite core's `snapshot` with `openingFor` on these fields:

| Part | Fields |
| --- | --- |
| Person | `you` |
| People | id, name, role, about, access as the viewer may see it |
| Conversations | id, kind, name, label, owner, maker, people of a closed channel, pair, creation time, time of the last message, unread count |
| Messages | id, conversation, author, text, time, thread, in order, including the line in place of earlier history |
| Pages | `since` for each conversation |

Two orders are normalized because neither store guarantees them: conversations made in the same millisecond and people added to a closed channel in the same millisecond. Both are sorted by time, then id.

The comparison covers:

- **Pages.** The newest 100 messages of `#general` outside threads, the message tied with the oldest of them, and `since` at that millisecond.
- **Old messages with recent replies.** The thread from before the first invite and the old thread with the newest reply both come back.
- **Routines.** The request and the agent's reply.
- **Agents.** The owner's DM with an agent from before the invite, and each member's DM with an agent, only for the person it belongs to.
- **Access.** Only the member and the peer see their conversation, not the owner or the admin. The owner doesn't see `#project-x`. Nobody but the owner sees text from before the limit in a channel.
- **Leaks.** A reply stored in `#general` with a thread id from `#project-x` brings no message from `#project-x` to the owner or the peer. The member, who reads both, gets each message in its own conversation.

### The one difference from SQLite

The baseline lists a known gap. When a member's opening has the line in place of earlier history, SQLite also drops `since` for that conversation. In `#general`, the admin, the member and the peer can't scroll back to `general 001` through `general 009`, though they may read them.

PostgreSQL keeps `since` in that case while older messages from the limit on exist. It uses the owner's value, a time after the limit. The test expects that difference and checks that SQLite still has the gap. Everything else must be equal.

### Query count

The test counts the statements each opening sends through a wrapper around the connection pool. It requires:

- the same count on every opening of a person, on both stores;
- the same PostgreSQL count at 100 and at 1,000 conversations, for the owner, the admin and the member;
- no statement sent twice in one opening;
- the conversations query before the messages query, and the messages query run with exactly the ids of the conversations in the opening.

A control test runs the opening followed by one unread count per conversation. The check catches it.

## Results

We ran `node scripts/postgres-opening.mjs` four times. Each run used 5 warm-up openings and 20 measured openings per person and store. Each round alternated who opened first and which store went first.

The table and preparation times below come from the fourth run. We prepared the data before timing each size. At 100 conversations, growing the SQLite fixture took 23.7 ms and copying it to PostgreSQL took 62.1 ms. At 1,000 conversations those steps took 202.5 ms and 221 ms.

The timing covers the work up to a complete opening in the test's process. On SQLite, it starts at the connection and ends when the snapshot arrives, as the baseline measures it. On PostgreSQL, it starts when the opening asks the pool for a connection and ends after the commit, through the wrapper that counts the statements. The pool is warm and the server runs in Docker on the same machine. Neither covers HTTP, events or rendering.

"Opening bytes" is the size of the compared fields as JSON. The 23 extra bytes for the admin and the member on PostgreSQL are the `since` entry that SQLite drops.

Version 0.7.1 with this change, Node.js 24.22.3, SQLite 3.54.1, PostgreSQL 18.7 (`postgres:18.7-trixie`, pinned by digest), macOS (Darwin 25.6.0) on arm64 with 18 cores and 64 GiB. Docker ran in a Linux virtual machine (Colima).

| Conversations | Messages | Person | Store | Conversations seen | Messages in the opening | Opening bytes | Queries | Median ms | P95 ms |
| ---: | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 507 | owner | SQLite | 73 | 393 | 90,675 | 254 | 3.37 | 4.15 |
| 100 | 507 | owner | PostgreSQL | 73 | 393 | 90,675 | 8 | 6.04 | 7.97 |
| 100 | 507 | admin | SQLite | 72 | 391 | 90,582 | 644 | 3.99 | 4.35 |
| 100 | 507 | admin | PostgreSQL | 72 | 391 | 90,605 | 8 | 6.08 | 7.46 |
| 100 | 507 | member | SQLite | 75 | 399 | 92,637 | 666 | 4.07 | 4.63 |
| 100 | 507 | member | PostgreSQL | 75 | 399 | 92,660 | 8 | 6.31 | 7.57 |
| 1,000 | 4,107 | owner | SQLite | 748 | 3,093 | 793,725 | 2,054 | 58.13 | 73.14 |
| 1,000 | 4,107 | owner | PostgreSQL | 748 | 3,093 | 793,725 | 8 | 39.25 | 50.65 |
| 1,000 | 4,107 | admin | SQLite | 747 | 3,091 | 797,232 | 5,144 | 61.21 | 70.16 |
| 1,000 | 4,107 | admin | PostgreSQL | 747 | 3,091 | 797,255 | 8 | 33.26 | 44.10 |
| 1,000 | 4,107 | member | SQLite | 750 | 3,099 | 795,687 | 5,166 | 64.15 | 72.40 |
| 1,000 | 4,107 | member | PostgreSQL | 750 | 3,099 | 795,710 | 8 | 30.38 | 45.13 |

Statement counts and opening sizes matched in all four runs. At 100 conversations, median latency across the three roles ranged from 3.37 to 4.38 ms on SQLite and from 5.85 to 6.78 ms on PostgreSQL.

At 1,000 conversations, PostgreSQL medians ranged from 25.58 to 39.25 ms for the owner, 24.98 to 33.26 ms for the admin and 25.92 to 30.38 ms for the member. SQLite medians across the three roles ranged from 56.21 to 64.15 ms. The SQLite statement counts match the baseline.

Compare latency only between runs on the same machine under the same load.

## Limits

- This benchmark covers people, conversations, unread counts and message pages. The server also loads visible agents, conversation settings, attachments, personal memories and board progress. It adds the [inbox](postgres-agents.md#inbox) to the web snapshot.
- An open request can fall outside the first page. Its author still receives the request and any answer needed for a board card, subject to current history limits. This does not pull in the entire thread.
- Paging back (`olderMessages`), threads (`threadMessages`) and search are outside this page.
- Restricted access (`PersonAccess`) follows the rules in `sees` and `seesAgent`. This benchmark uses unrestricted, active people.
- PostgreSQL breaks ties at the 100th most recent reply by thread id. SQLite orders replies by time alone, so the two stores may select different threads at that boundary. The fixture covers ties on the main timeline only.
- A reply whose thread starts in another conversation comes alone, without its root, even when the person reads both conversations. SQLite brings the root as well. The schema allows such rows, but the chat doesn't write them.
- The measurement runs in the test's process against a server on the same machine. It doesn't cover the network of a real deployment, concurrent openings or a cold pool.
