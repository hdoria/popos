# PostgreSQL proof results

This page collects the original results of the [PostgreSQL proof](postgres-proof.md) and checks them against four conditions for moving the server's storage to PostgreSQL. The [restore guide](postgres-restore.md) covers the later changes to access recovery.

1. The chat flow works on PostgreSQL.
2. Opening the chat avoids a separate query for each conversation.
3. A restore keeps the installation's data and access.
4. No data crosses the limits of an installation or a channel.

Each result links to the page and the tests that hold the details. Everything ran in the test process against disposable PostgreSQL servers. The web server still runs on SQLite. No result covers HTTP, server-sent events, a real deployment or production data.

## Conditions

| Item | Value |
| --- | --- |
| PostgreSQL | 18.7, from `postgres:18.7-trixie` pinned by digest ([Version](postgres-proof.md#version)) |
| Node.js | 24.22.3 |
| SQLite | 3.54.1 |
| Machine | macOS (Darwin 25.6.0) on arm64, 18 cores, 64 GiB. Docker in a Linux virtual machine (Colima) on the same machine. |
| Code | Version 0.7.1 with the proof's changes |

Run the integration tests with `POSTGRES_PROOF=1 npx vitest run test/postgres-*.test.ts --maxWorkers=2`. Omit `POSTGRES_PROOF=1` to skip the tests that need Docker.

| Run | With Docker | Without Docker |
| --- | --- | --- |
| Original proof | 90 passed | 18 passed, 72 skipped |
| After adding the four access recovery tests | 94 passed | 18 passed, 76 skipped |

## Results by area

| Area | Result | Evidence |
| --- | --- | --- |
| Concurrent invite | When two connections use the same invite at once, only one creates a person. When two people use different invites and claim the same name, only one gets it. A failed join leaves no person, key, activity entry or event. The invite remains valid. | [Accepting an invite](postgres-proof.md#accepting-an-invite), [`postgres-invites.test.ts`](../test/postgres-invites.test.ts) |
| Messages | In a closed channel, the same answers, events and unread counts as the SQLite core for the same calls. A message is written once, and its events follow the commit. Five messages written in one millisecond keep their order after a restart. | [Talking in a closed channel](postgres-proof.md#talking-in-a-closed-channel), [`postgres-closed-channel.test.ts`](../test/postgres-closed-channel.test.ts) |
| Reads | Marking read twice gives the same result. Two people marking read at once both end with the stored counts. Paging back, threads and search follow the SQLite rules, with the differences listed below. | [Reading back](postgres-channel-revocation.md#reading-back), [`postgres-channel-revocation.test.ts`](../test/postgres-channel-revocation.test.ts) |
| Revocation | Messages written after the commit that takes a person out of a closed channel never reach them, on pages already open or opened later, also after the database restarts. From that commit, their pages, threads, searches and openings leave the channel out. A batch queued before the commit can still arrive late on pages that were already open. Answers and events match the SQLite core. | [Taking someone out of a closed channel](postgres-channel-revocation.md), [`postgres-channel-revocation.test.ts`](../test/postgres-channel-revocation.test.ts) |
| Isolation between installations | One installation's credentials fail on the other's server, and an installation refuses another's database. Invites, keys, events and page handles of one installation do nothing in the other, also when both use the same ids. Stopping one database leaves the other installation running. | [What `verify` checks](postgres-proof.md#what-verify-checks), [`postgres-proof.test.ts`](../test/postgres-proof.test.ts), [`postgres-channel-revocation.test.ts`](../test/postgres-channel-revocation.test.ts) |
| Isolation between channels | Only channel members see a closed channel. A reply in a different conversation cannot pull in the original message from that channel. Only the owner reads channel messages from before the history limit. | [How it was compared with SQLite](postgres-opening.md#how-it-was-compared-with-sqlite), [`postgres-opening.test.ts`](../test/postgres-opening.test.ts) |
| Restore | With the original offline, the restore checks the snapshot on a new server, invalidates recovered sign-in keys and unused invites, and applies later channel removals before anyone can sign in. The other installation is unchanged. An incomplete copy or registry stops the restore. | [Restoring an installation](postgres-restore.md), [snapshot tests](../test/postgres-restore.test.ts), [access tests](../test/postgres-restore-revocation.test.ts) |

## Queries and latency when opening the chat

These rows come from the fourth run of `node scripts/postgres-opening.mjs`, with 5 warm-up and 20 measured openings per person and store, under the conditions above. [Results](postgres-opening.md#results) has the full table, including the admin.

| Conversations | Person | Store | Conversations seen | Messages in the opening | Queries | Median ms | P95 ms |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 100 | owner | SQLite | 73 | 393 | 254 | 3.37 | 4.15 |
| 100 | owner | PostgreSQL | 73 | 393 | 8 | 6.04 | 7.97 |
| 100 | member | SQLite | 75 | 399 | 666 | 4.07 | 4.63 |
| 100 | member | PostgreSQL | 75 | 399 | 8 | 6.31 | 7.57 |
| 1,000 | owner | SQLite | 748 | 3,093 | 2,054 | 58.13 | 73.14 |
| 1,000 | owner | PostgreSQL | 748 | 3,093 | 8 | 39.25 | 50.65 |
| 1,000 | member | SQLite | 750 | 3,099 | 5,166 | 64.15 | 72.40 |
| 1,000 | member | PostgreSQL | 750 | 3,099 | 8 | 30.38 | 45.13 |

- **Queries.** A PostgreSQL opening sends 8 statements, `BEGIN` and `COMMIT` included, at both sizes. On SQLite the count grows with the conversations in the installation. The test fails if an opening adds a query per conversation ([Query count](postgres-opening.md#query-count)).
- **Latency.** In the fourth run, SQLite had the lower median at 100 conversations for both the owner and the member. PostgreSQL had the lower median at 1,000. A separate run with the same sample size and software versions reproduced that pattern and the query counts. The timings varied between runs.
- **What the time covers.** The work up to a complete opening in the test's process, with a warm pool and the server on the same machine. It leaves out HTTP, events, rendering, concurrent openings, a cold pool and a network between server and database.

Reading back also stays flat. `olderMessages`, `threadMessages` and `searchMessages` send the same number of queries with 200 more conversations ([Query counts](postgres-channel-revocation.md#query-counts)).

## Differences from SQLite

- **Earlier page marker.** When an opening shows one line in place of history from before the limit, PostgreSQL keeps `since` while the person still has older messages they can read. SQLite drops it, a [known gap](chat-baseline.md#known-gaps) of the baseline.
- **Ties at the edge of a page.** `olderMessages` on PostgreSQL never splits the messages of one millisecond. SQLite ends the page at the 100th message and skips the rest of that millisecond.
- **Ties among the newest replies.** At the 100th newest reply, PostgreSQL breaks ties by thread id and SQLite by time alone, so the two may pick different threads. The fixture doesn't cover this case.
- **Thread root in another conversation.** Such a reply comes alone on PostgreSQL. SQLite also brings its root when the person reads both conversations. The chat doesn't write such rows.
- **When `sendMessage` answers.** PostgreSQL answers after the commit and rejects the call on failure. SQLite answers before writing and only logs a later failure.
- **Search.** PostgreSQL reads up to 20,000 rows into Node to compare words with `foldText`, and has no `busy` pause between searches.

## Limits of the proof

- **Web server.** Nothing connects the PostgreSQL store to the HTTP server or its event streams. `ChatSessions` stands in for them in the tests. `answerRpc` answers 7 of the 319 page methods and refuses the others. `answerServer` answers `auth`, `invite-info` and `join`.
- **Data.** The original schema had 10 public tables, plus `meta.installation` and `meta.schema_migrations`. Migration 0004 adds `channel_revocations` and `meta.revocation_registry`. Agents, mentions, pictures and files, set-aside channels, the inbox, writing in conversations between two people and creating routines aren't supported. Documents, the wiki and WhatsApp keep their own stores.
- **Access.** The proof recorded on 2026-12-18 refused invites that brought back a removed person or limited what a new member could see. Its opening comparison with SQLite included neither restricted nor removed people, and it lacked the owner's settings store. A separate test refused an opening for a removed person ([`postgres-invites.test.ts`](../test/postgres-invites.test.ts)). The later [member access implementation](postgres-member-access.md) supports selections in invites and has [separate tests](../test/postgres-member-access-proof.test.ts).
- **Revocation after the copy.** In a separate check after the original run, someone removed after the backup could sign in with the old key and read the channel again. The [regression test](../test/postgres-restore-revocation.test.ts) now requires that the key fail and both removals hold. Recovery depends on a trusted record kept separately from the copy. The proof uses disposable installations only.
- **Copies.** A copy holds only the database and the secrets, without files. It isn't encrypted and stays on the machine that made it. Times were measured on an installation with 13 rows.
- **One server per installation.** The chat and the open pages keep their state in the server's process.

## Against the conditions

| Condition | Status | Why |
| --- | --- | --- |
| The chat flow works | Met in the test process | Invite, closed channel, messages, unread counts, reading back and revocation pass and match SQLite. The web server doesn't run them. |
| No query per conversation | Met | 8 statements at 100 and 1,000 conversations. Reading back stays flat with 200 more conversations. |
| Restore keeps data and access | Verified on disposable installations | The copy supplies the data at the recovery point. Later revocations restrict access. People need new credentials. The operational backup still needs testing. |
| Isolation between installations and channels | Met in the tested scenarios | No test found a leak between installations or channels. The opening comparison has no restricted access. |
