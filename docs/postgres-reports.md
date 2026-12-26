# Reports on PostgreSQL

Owners and administrators can review the weekly report, usage and executions. The server checks the active base role from the session’s person ID on every call, including later pages and step lookups. A custom role cannot grant access. Each call reads one read-only `REPEATABLE READ` snapshot.

## What counts

All four views use the same [visibility checks](../src/core/postgres/operations-reports.ts) before counting attempts, computing percentiles or reading previews.

- In a channel, the reader must be able to read both the request and any answer. Only the owner can see history before the first invitation.
- A closed channel requires current membership, even for the owner. New members see attempts after their entry. For messages in the same millisecond, the saved sequence decides. If the sequence is missing, the server excludes ties. A reader who kept access when the channel closed keeps that history.
- Only the participant sees a DM with its agent. Private conversations between two people never contribute.
- Only the requester sees attempts without an answer and decisions on their own proposals. A routine's run [with nothing new](postgres-routines.md#a-run-with-nothing-new) also counts for whoever else reads its request, which says so. A published answer in a shared channel can count for another reader. That reader cannot see the requester’s decision.
- After a removal or demotion commits, the next call uses the new access. A page already returned may still reflect the earlier snapshot.

Each completed attempt counts separately, including retries and continuations. The time is `agent_replies.finished_at`, in milliseconds. Pending and running attempts stay out. Calendar boundaries use the server’s local time zone.

## Weekly report

`report({ week })` selects the calendar week containing the timestamp, starting Monday at midnight. Omitting `week` selects this week. Each active agent gets six weeks of history, oldest first, including weeks with no activity. The selected week includes up to six recent problems per agent. A problem opens the answer when available or the visible request otherwise.

| Stored result | Execution status | Weekly report |
| --- | --- | --- |
| Published answer | `done` | Successful |
| Unexpired proposal or question waiting for the reader | `waiting_approval` or `waiting_input` | Successful |
| Answer with `agent_replies.truncated` | `limit_reached` | Cut short by the provider’s output limit or the server’s answer length limit |
| Service failure | `failed` | Failed |
| Interrupted attempt | `interrupted` | Counts toward attempts |
| Cancellation or revocation | `stopped` | Counts toward attempts |

Declining a proposal adds a refused approval to the requester’s report. The answer that proposed the action can still have succeeded. A [note to keep](postgres-agent-memories.md) comes with an answer, so that answer counts as work done, and declining the note is not a problem of the answer. The server has no skill or work attribution or budget pauses for these replies. The corresponding lists stay empty and `paused` is zero.

Tool statistics count each offered tool a round asks for. One that asks for [several at once](postgres-agents.md#several-lookups-at-once) counts every one: five pages of the wiki are five uses, and the same page asked twice at once is read once and is one use. A request with valid arguments counts even if the server didn't make it, such as a lookup past the limit. They show the 95th percentile duration of the service calls that asked for the tool and the fraction of requests with invalid arguments. What was asked for at once came in the same service call, so each has its whole duration. A failure on a later round belongs to that later round. The recorded time includes the provider call. It does not measure time spent making a decision or carrying out an approved action.

## Monthly usage

`usage()` groups the month’s [reply receipts](../db/migrations/0040_reply_receipts.sql) by day, agent and configured model. Multiple rounds count as one attempt and their service times add up. A round's tokens and time count once, however many tools it asked for: the receipt names each in `calls` ([`0089`](../db/migrations/0089_receipt_calls.sql)). Attempts without receipts still appear in executions and the weekly attempt counts. Historical attempts can predate receipt collection, and rounds from before `calls` stay as they were: the same tool asked several times at once is one use, and different ones are none. If saving a receipt fails, the server logs the error class and code and continues the reply. Usage may undercount these attempts.

Usage sums reported tokens. An unknown count contributes no tokens and its receipt still counts for time and attempts. A single execution displays a token total only when all its rounds have counts. Weekly averages include measured attempts for each metric and default to zero without measurements. Models use the `endpoint` engine. The receipts contain no billing amounts, so `apiUsd` remains zero.

### Behind the scenes

Summaries, wiki pages, questions about documents, the reading of a file that arrived, [drafts of agents](postgres-agents.md#a-draft-from-a-description) and [choosing which agent answers in a channel](postgres-agents.md#when-the-ai-chooses) also call the AI service. Each call leaves one row in [`ai_usage`](../db/migrations/0065_ai_usage.sql): its purpose, who asked, the provider, the model, the reported tokens, the time and whether it worked. It never keeps what was sent or received. As with the replies’ receipts, a call without a count still counts, with unknown tokens: one that timed out may have cost something, and one a subscription had no room for cost nothing. A call stopped before it left leaves no row when a key would have answered: it was over its limit, or what allowed it had ended. If saving the row fails, the server logs the error class and code and the answer goes on.

`others` groups this month's calls into summaries, wiki, documents, agent drafts, choices of who answers in a channel and answers spoken in [calls](postgres-calls.md#com-um-agente), for the whole installation. It also counts, from the receipts, what the agents [nobody mentioned](postgres-agents.md#when-no-one-is-mentioned) read and had nothing to add to, and what one the AI chose had spent when it was archived or left [before it answered](postgres-agents.md#when-the-ai-chooses). Those are left out of the rows above and of the executions, even for whoever wrote. The rows above cover only conversations the reader can see. These totals cover everyone, so they name nobody and don't say which summaries came from private chats. They stay out of `total`, `replies` and `lastMonth`. A purge clears who asked and keeps the row.

### Compared with last month

The comparison covers the prior month up to the equivalent day and minute, capped at that month’s end. Without any known token count in the comparable prior period, `lastMonth` is absent.

### Monthly limit

An owner or administrator can set how many tokens the AI services may use here each calendar month, in Usage or with `setAiLimit({ tokens })`. Without a limit nothing stops, and the month is counted all the same. Zero stops every call. `null` takes the limit away. Each change leaves an entry in the [team history](postgres-team-history.md), with the value before and after.

It covers every call to an AI service on the installation: replies, a reply's later rounds, routines, summaries, the wiki, questions about documents, the reading of a file that arrived, drafts of agents and choosing who answers in a channel. It doesn't matter who asked or whether a key or a subscription answers. Checking a key or signing in to a subscription doesn't count. `usage().limit` carries the limit, the month's count and how much of it is only held. That count covers everyone, so it can be higher than `total`, and it names nobody.

Before a call leaves, one statement adds to [`ai_months`](../db/migrations/0070_ai_limit.sql) the most the call may use: about one token for every three bytes of what it sends, the longest answer it may give, and an allowance per file. A Grok subscription may ask its model up to three times in a call that offers a tool, and takes room for all three. If that would pass the limit, nothing is sent, so calls made at the same time can't pass it together. When the call ends, the count drops to what it really used.

The allowance is an estimate: 5,000 tokens per picture, and for a PDF one per 20 bytes with a minimum of 5,000. A long PDF with only words in it can use more than its room. The month then ends above the limit by that much, and the next call stops.

| How the call ended | What stays counted |
| --- | --- |
| With a count from the provider | That count, even above the room it took |
| On a timeout, a stopped reply or a connection lost in the middle, or without a count | All the room it took, since it may have been billed |
| With the provider's own error (HTTP 500, 503 or 529) | Nothing |
| With a 408, or a gateway's error (such as 502 or 504) | All the room it took: the model may have begun |
| Turned away, out of plan, signed out, or never sent | Nothing |

A call that waits its turn in a subscription holds its room while it waits. This is why calls can stop a little before the limit, and why connections lost over and over can use it up. An administrator can raise the limit at any time.

`usage().limit.held` is the part of the count that is only room: of calls in progress, and of those that ended without a final count. The card shows it apart from the total. One person can fill the month this way, by sending large files and stopping each reply: a PDF of 8 MB holds about 420,000 tokens. The card shows that this happened but not who did it, and there is no limit per person yet.

At the limit, a reply ends as `spending-limit` with a note from the agent, and summaries, the wiki, questions and drafts of agents say the same to whoever asked. A file still arrives, without a suggestion. Nothing is tried again by itself: once the limit goes up or the month turns, whoever asked can try again.

The count belongs to the month in which the call left, by the server's clock. Deleting a conversation or purging a person doesn't lower it. If the count can't be read, nothing is sent and the call fails as `unavailable`. If it can't be corrected afterwards, the answer goes out and the whole room stays counted. A restored backup comes back with the limit and the count it had.

On an installation already in use, the count starts from the tokens recorded so far.

## Executions

`executions({ days, agentId, status, beforeAt, beforeId })` accepts 1 to 35 rolling days. The optional status filter groups successful attempts under `ok`, failures under `failed` and other completed attempts under `stopped`. The list includes visible archived authors. Attempts without receipts use elapsed time since start or, if unavailable, creation.

`account` is on the rows a [subscription](adr/0012-assinaturas.md) answered, with the name it has now, and without a name once it was removed. Rows a provider’s key answered have none, nor do receipts older than this field. This list opens for the same administrators who see every account’s name where subscriptions are connected.

The server orders by completion time and ID descending. Each page contains at most 50 rows. Send both values in `next` as `beforeAt` and `beforeId` with the same filters. Count, error rate and nearest-rank percentiles cover the entire filtered selection, even on the last page.

Pass the row ID as `messageId` to `executionSteps`. The ID is the answer’s message ID when available. An attempt without an answer uses its own ID and an empty preview. Steps include only recognized tool names, round numbers, durations and outcomes. A round that asked for several tools has a step for each, and only the first carries the duration, because it is of the one service call they came in. The server never returns arguments, tool outputs or retry instructions. Missing and inaccessible attempts give the same refusal.

## Verification

Run `npm test -- test/postgres-operations-reports.test.ts` for the rules, and `test/postgres-ai-limit.test.ts` for the monthly limit. With Docker available, run `POSTGRES_PROOF=1 npm test -- test/postgres-operations-reports.test.ts` for the [two-installation proof](postgres-proof.md), including revocation, membership boundaries, tied pages, partial usage and private decisions.
