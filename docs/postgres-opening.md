# Chat opening on PostgreSQL

`openingFor` in `src/core/postgres/opening.ts` returns the viewer's profile, the people and conversations they can see, unread counts and the first page of each conversation. The proof compares these fields with a recorded reference and checks that adding conversations leaves the query count unchanged for each viewer. Both the proof and the benchmark use PostgreSQL alone.

## Run it

Use Node.js 24 from the repository root, after `npm ci`, with a running Docker engine. The test starts its own disposable PostgreSQL servers, as [the PostgreSQL proof](postgres-proof.md) does, and removes them at the end.

```sh
# Check the contract at 100 and 1,000 conversations
export NODE_OPTIONS=--no-experimental-sqlite
POSTGRES_PROOF=1 npx vitest run test/postgres-opening.test.ts

# Take 20 samples after 5 warm-up openings per person
node scripts/postgres-opening.mjs

# Optional HTTP and event stream measurement, with warm and empty pools
npm run build
POSTGRES_PROOF=1 POSTGRES_WEB_OPENING=1 npx vitest run test/postgres-web-opening.test.ts --reporter=verbose
```

Use `node scripts/postgres-opening.mjs [samples] [warm-up] [conversations...]` to choose the sample counts and increasing sizes of at least seven conversations. The script prints the environment, preparation times, results and SQL for each measured person at the first size. The workflow uses one warm-up opening and three samples. It checks query counts without a latency threshold.

The [HTTP measurement](plans/postgres-decision.md#tempo-de-abertura-pelo-http) uses a separate installation with two people. It measures the owner's and member's openings one at a time and together, from the request for a compressed event stream through parsing the snapshot.

## What an opening reads

`openingFor` uses one read-only `REPEATABLE READ` transaction on one connection. It reads profiles, roles, access and the history limit (the time of the earliest invite). It selects the conversations visible to the viewer, then reads page boundaries, messages, attachment details and unread counts for those conversations in batches. The same transaction reads permissions, agents, pending replies in visible DMs, board progress and personal memories. A viewer without DMs skips the pending DM query.

The transaction starts with `SET LOCAL jit = off`. On a large installation PostgreSQL chose to compile the message query on every opening, and compiling took longer than running it. With 250 people, 400 conversations and 90,977 messages, on PostgreSQL 18.7 with the image's defaults, the time PostgreSQL spent on one opening fell from 1,976 to 719 ms for a member of every conversation, from 1,749 to 541 ms for the owner and from 1,894 to 467 ms for a member of few (medians of 20 openings a side, alternating, on a busy machine). Compiling started between about 4,900 and 7,600 messages in an opening and never paid for itself at any size measured. The setting ends with the transaction, so no other statement on that connection changes.

The first page uses `OPENING_PAGE` (100) and includes the following messages.

- The newest 100 messages outside threads, plus every message in the same millisecond as the oldest of them. The next page starts strictly before that millisecond, so a tie never splits across pages.
- The threads of the conversation's newest 100 replies, each with all its replies, wherever the thread started. An old message with a recent reply comes back with its thread.
- The last request of each routine the person sees, however old, with the first reply from the routine's agent after it, each with its replies. A run [with nothing new](postgres-routines.md#a-run-with-nothing-new) left no reply, so its request comes alone. A routine moved to another conversation has its last request where it ran before, for whoever reads both, until it runs again. The [older runs](#older-runs) come later.

For each conversation with older visible messages outside threads, `since` gives the time of the page's oldest timeline message.

Messages written in the same millisecond keep the order they were written in (`seq`).

The database enforces the following visibility limits during the read.

- A message reaches the opening only as a root picked in its own conversation, or as a reply in the same conversation as its root. A reply in an open channel whose thread id names a message in a closed channel brings only the reply.
- Before the history limit, a channel's messages are the owner's. For anyone else the statement returns such a message as its conversation only, with no id, author, text, time or thread. The opening puts one line in its place.

The migration `0003_opening_pages.sql` adds partial indexes for the timeline outside threads, the newest replies, the replies of a thread and routine requests.

## Older runs

A routine that runs every hour asks 8,760 times a year, and each run brings its thread. So the opening leaves out the runs from before its pages, except the last one of each routine. They come in two ways:

- **In the conversation,** with its older pages (`olderMessages`), as any other message. What a page reads for its calendar doesn't show there before that: the conversation still starts at `since`.
- **On the routines page,** with `routineRuns({ from, before? })`, in `src/core/postgres/routine-history.ts`. The page asks for the week it shows and three days before it, and again when someone goes further back. Leve doesn't open on PostgreSQL.

One answer brings the runs from `from` until `before`, each with its whole thread, and how each one went for whoever it ran for. When there are more than 500, it brings the newest 500, plus any others of the oldest one's millisecond, and `since` says where to go on from. The first answer, without `before`, also brings the last 14 runs of each routine, which its card draws, however old. The card says those are its last runs, and not how many there were: a page has only part of them.

`from` and `before` are whole numbers of milliseconds that a page can hold exactly. Anything else is refused before the database reads it.

It gives out what `olderMessages` would: only runs in conversations the person reads, and from the history limit on, with nothing that says there were others. And only of the routines they see, the ones the page draws. Runs of a deleted routine, or of someone else's personal one, come only with the conversation's pages, so nothing here tells one from the other. A routine that starts to be shown to someone while their page is open has its older runs there at the next opening.

A page keeps what it read until the next opening, and never asks twice for the same days. If the runs don't come, it says so and offers to try again, since days without them would read as days without a run. A page asks nothing of a server from before this call.

The list of what agents did, under the bell, is made of the messages at hand. It used to go back over every run and now stops earlier, growing with what the page reads.

SQLite still opens with every request.

**Measured** on 26 December 2026, on an Apple silicon Mac with 10 cores and 16 GB, in the test's process, with PostgreSQL 18.7 and its defaults on the same machine: 22,237 messages, 12,411 of them runs (one routine every hour for a year in a busy channel, ten every day for a year). Medians of 20 openings a side, alternating, after 3 to warm up:

| Person | | Before | After |
| --- | --- | ---: | ---: |
| Owner | Time | 407 ms | 42 ms |
| Owner | Messages, of them runs | 19,065, 11,316 | 2,043, 1,043 |
| Owner | Size as JSON | 11.6 MB | 1.2 MB |
| Member | Time | 384 ms | 39 ms |
| Member | Messages, of them runs | 18,545, 10,998 | 2,049, 1,043 |
| Member | Size as JSON | 8.8 MB | 0.9 MB |

The runs still in the opening are the ones in each conversation's page and the threads of its newest 100 replies. The week of the routines page takes one more read of 18 ms (338 runs, 0.3 MB), and 500 older runs one of 22 ms (0.5 MB). No new index was needed: finding every routine's last request takes 0.4 ms with the one on routine requests, and a routine that ran once a year ago beside the hourly one, or that moved from another channel, made no difference that this measurement can tell.

## How it was compared with SQLite

The former proof ran the [chat baseline](chat-baseline.md) against both stores. We recorded the four fictional viewers' openings from the original core at `74f631e6` after writing the history and before marking any messages read. [The reference](../test/fixtures/postgres-opening/reference.json) uses stable names for generated ids, a fixed first invite and fixed creation and join times. Conversations and their people are ordered by time, then id. Messages retain their original order, including ties.

`referenceOpening` in [the fixture helper](../test/helpers/postgres-opening-fixture.ts) expands the common run of `general 010` through `general 110` between the message ids listed in `before` and `after`. Four extra channel patterns repeat beyond the seven original conversations. Each viewer's `extraUnread` records the unread count for each pattern, with `null` for a hidden channel. The reference covers the projected fields below. Like the old transfer to PostgreSQL, the fixture leaves out channel agent assignments and local run metadata. The seed fixes the original unread marks as inputs. The separate chat tests cover unread marks as messages arrive.

At each size, `seedOpening` writes the input rows directly into a disposable PostgreSQL database in a single transaction with the migration credentials. The seven conversations contain 135 messages. Each additional channel adds three messages and one reply, for 507 messages at 100 conversations and 4,107 at 1,000. The proof checks the counts and the earliest invite time, then reads the openings with the application credentials. It compares the following fields for the owner, admin, member and peer.

| Part | Fields |
| --- | --- |
| Person | `you` |
| People | id, name, role, about, access as the viewer may see it |
| Conversations | id, kind, name, label, owner, maker, people of a closed channel, pair, creation time, time of the last message, unread count |
| Messages | id, conversation, author, text, time, thread, in order, including the line in place of earlier history |
| Pages | `since` for each conversation |

The proof also checks the two agent ids and covers these cases.

- **Pages.** The newest 100 messages of `#general` outside threads, the message tied with the oldest of them, and `since` at that millisecond.
- **Old messages with recent replies.** The thread from before the first invite and the old thread with the newest reply both come back.
- **Routines.** The request and the agent's reply.
- **Agents.** The owner's DM with an agent from before the invite, and each member's DM with an agent, only for the person it belongs to.
- **Access.** Only the member and the peer see their conversation. The owner doesn't see `#project-x`. Nobody but the owner sees text from before the limit in a channel.
- **Leaks.** A reply stored in `#general` with a thread id from `#project-x` brings no message from `#project-x` to the owner or the peer. The member, who reads both, gets each message in its own conversation.

### The one difference from SQLite

The recorded views for the admin, member and peer lack `since` in `#general` because the old snapshot replaced earlier history with a notice. Those people could still read `general 001` through `general 009`. PostgreSQL keeps the cursor at the same time as the owner's, 21 seconds after the first invite. The test checks that the reference lacks those three cursors and applies exactly that correction before comparing the complete views.

### History and private delivery

The proof also runs the original seven conversations separately from the timed openings. It marks `#general` read for the admin and the private conversation read for the member. It compares each opening and the separately listed routines with [the views recorded after those reads](../test/fixtures/chat-baseline/views.json), then opens the chat again. This case assigns `scribe` to `#general` so the channel routine is visible.

For all four readers, `olderMessages` keeps `general 010` and `general 011` together on the first page and returns the nine earlier numbered messages on the final page. Only the owner gets the three messages from before the first invite. In the thread started by `pre-root`, the other three readers get the notice and the later reply. The owner gets the original message and the reply.

The proof checks that the owner and admin cannot page, open a thread, mark the private conversation read or send to it. When the peer sends a message, only the two participants receive the events and see the message on reopening.

The older runs have their own cases, in `test/postgres-routine-history.test.ts` and `test/routine-history-ui.test.tsx`.

Six more cases in `test/postgres-opening.test.ts` check page boundaries, replies grouped with an older root, equal timestamps, a routine and its reply, and a jump back to an earlier message. They run in the PostgreSQL job with SQLite disabled. The general test run skips them.

### Query count

The test counts statements through a wrapper around the connection pool. It checks the following for the owner, admin and member.

- Each sample for that person and size sends the same SQL statements.
- The statement count stays constant as the number of conversations grows.
- Each statement appears only once in an opening.
- The conversations query runs before the message query. The message query receives exactly the ids of the visible conversations.

A control test adds one unread query per conversation and checks that the wrapper detects the repetition.

## Results

**Historical measurements.** The table below comes from the original two-store benchmark documented at commit `491a7ba3`. Its eight PostgreSQL statements covered an earlier version of `openingFor`. The current script measures the additional reads described above, and shorter fixture ids change the byte counts. Run the script to collect current results.

We ran `node scripts/postgres-opening.mjs` four times. Each run used 5 warm-up openings and 20 measured openings per person and store. Each round alternated who opened first and which store went first.

The table and preparation times below come from the fourth run. We prepared the data before timing each size. At 100 conversations, growing the SQLite fixture took 23.7 ms and copying it to PostgreSQL took 62.1 ms. At 1,000 conversations those steps took 202.5 ms and 221 ms.

The timing covers the work up to a complete opening in the test's process. On SQLite, it starts at the connection and ends when the snapshot arrives, as the baseline measures it. On PostgreSQL, it starts when the opening asks the pool for a connection and ends after the commit, through the wrapper that counts the statements. The pool is warm and the server runs in Docker on the same machine. Neither covers HTTP, events or rendering.

"Opening bytes" is the size of the compared fields as JSON. The 23 extra bytes for the admin and the member on PostgreSQL are the `since` entry that SQLite drops.

Original benchmark environment, version 0.7.1, Node.js 24.22.3, SQLite 3.54.1, PostgreSQL 18.7 (`postgres:18.7-trixie`, pinned by digest), macOS (Darwin 25.6.0) on arm64 with 18 cores and 64 GiB. Docker ran in a Linux virtual machine (Colima).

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

- On a server from before `routineRuns`, a page opened from a newer one draws only the runs its opening brought.
- The historical table covers people, conversations, unread counts and message pages. The server adds the [inbox](postgres-agents.md#inbox) to the web snapshot.
- An open request can fall outside the first page. Its author still receives the request and any answer needed for a board card, subject to current history limits. This does not pull in the entire thread.
- Paging back (`olderMessages`) and threads (`threadMessages`) are checked outside the timed openings. Search is outside this proof.
- Restricted access (`PersonAccess`) follows the rules in `sees` and `seesAgent`. This benchmark uses unrestricted, active people.
- PostgreSQL breaks ties at the 100th most recent reply by thread id. SQLite orders replies by time alone, so the two stores may select different threads at that boundary. The fixture covers ties on the main timeline only.
- A reply whose thread starts in another conversation comes alone, without its root, even when the person reads both conversations. SQLite brings the root as well. The schema allows such rows, but the chat doesn't write them.
- The measurement runs in the test's process against a server on the same machine. It doesn't cover the network of a real deployment, concurrent openings or a cold pool.
