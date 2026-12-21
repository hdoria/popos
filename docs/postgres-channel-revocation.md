# Taking someone out of a closed channel on PostgreSQL

This page is part of the [PostgreSQL proof](postgres-proof.md). It describes what changes for a person who is taken out of a closed channel while the installation's data lives in PostgreSQL. Once the change commits, messages written afterwards reach none of the person's pages, including pages opened later. The other people in the channel are not affected, and the rest of the chat stays available to the person. The web server serves this chat to the app's page (`src/server/postgres-chat.ts`, [docs/server.md](server.md#the-chat)).

## What the person taken out gets

`setChannelPeople` in `src/core/postgres/chat.ts` takes the person out in one transaction (see [Talking in a closed channel](postgres-proof.md#talking-in-a-closed-channel)). From its commit:

- Messages written in the channel, and their unread counts, are not addressed to the person. No unread row is written for them.
- The person gets one `conversation_removed` event for the channel. Events queued before the commit, for changes made while the person was still in the channel, arrive first.
- `olderMessages`, `threadMessages`, `sendMessage` (also as a reply in a thread), `markRead` and `setChannelPeople` on the channel are refused with the SQLite error. `searchMessages` finds nothing from the channel, also when it names the channel, as on SQLite.
- The opening (`snapshot`) does not include the channel: not its id, name, people, messages or unread count.
- Other conversations are not affected. A channel open to everyone stays available, and so do its pages and search.

`test/postgres-channel-revocation.test.ts` compares PostgreSQL with the answers and events captured from the original core at `74f631e6` in `test/fixtures/postgres-channels/channel-revocation.json`.

## Reading back

`src/core/postgres/history.ts` answers `olderMessages`, `threadMessages` and `searchMessages` with the rules of the SQLite core: those methods in `src/core/index.ts`, `Db.messagesBefore` and `Db.recentMessages` in `src/core/db.ts`, `People.pageFor` in `src/core/people.ts` and `src/core/message-search.ts`. `answerRpc` in `src/core/postgres/server-messages.ts` checks their params as `src/shared/rpc.ts` does and returns the same reply shapes.

Each call reads one read-only `REPEATABLE READ` transaction. It takes only the caller's id. The caller's role and access, and the people in the conversation, come from the database. The history limit applies as in an opening: a member reads a channel's messages from the limit on, with one line in place of what came before.

A search hit names its author when the reader can see that agent. A shared channel can include messages by agents the reader cannot see. Such messages still match, with a blank author. In a private agent conversation, the result names the agent even when the person wrote the matching message. The server reads the current access rules and resolves agent names for the returned hits in the same transaction.

`test/postgres-message-search.test.ts` covers these names, the row and time limits, snippets, accents, private conversations and closed channels. `test/postgres-member-access-proof.test.ts` repeats a search after the reader loses access to a private conversation.

Behavior that differs from SQLite:

- **Ties at the edge of a page.** `olderMessages` never splits the messages of one millisecond. When the 100th message of a page has the same time as older messages, the page includes them too. The next page starts before that millisecond. On SQLite, the page ends at the 100th message, and the next page skips the other messages of that millisecond.
- **Search folding.** PostgreSQL reads the newest 20,000 messages of the person's conversations in the last 180 days, as SQLite does. The words are then compared in Node with `foldText`, because the proof adds no extension to the database.
- **No `busy` pause.** The search has no pause between searches. On PostgreSQL, a search does not block other requests.

## Pages connected to the chat

`ChatSessions` in `src/core/postgres/sessions.ts` keeps the pages that each signed-in person has open, as the web server's event streams and `Viewers` do in `src/server/people.ts`. A page is connected with the person that the server's sign-in found. The tests sign people in with their keys through `Signins` and the installation's answer to `auth`.

- **Events.** The chat numbers each batch of events in the order it was queued (`PostgresChat.posted`). A batch reaches every page of its person that was connected before the batch was queued. A page connected later opens with what was committed by then. Therefore a page that signs in again after the person was taken out never gets a batch queued for them before, however slow the listener.
- **Open conversation.** When the person is taken out, the chat tells `ChatSessions` at the commit (`PostgresChat.onLeave`). Each of the person's pages that had the channel open then has no conversation open. This does not wait for the event to reach the page. A late `conversation_removed` event does not close a conversation that the person opened after they were let back in.
- **Refusals and failures.** A page that names a conversation the person does not read has no conversation open. A page whose opening fails in the database keeps what it had. When a page closes, the person looks at the conversation open on the page they used last.
- **Closing a page.** When a page closes, the chat stops counting new messages there as read. If the most recently used page is switching channels, the chat waits for the result before restoring its selection. A failed switch leaves the last successful selection in place. A refusal clears it.
- **Failed restore.** If marking the remaining page's conversation as read fails, the close reports the error and the previous unread count stays intact. New messages still count as read while that page remains active. Closing it, switching channels or losing access ends that tracking.
- **Pending reads.** The chat checks the selection before opening a channel, after getting access and before recording which channel the person is watching. If the remaining page closes or a newer selection replaces it while the restore waits, the restore leaves unread messages alone. A read already started while the selection was active can finish. Each connected page remembers its own channel even if another page finishes opening first.
- **Let back in.** The chat also drops the person's open conversation at the commit. When the person is let back in, new messages in the channel count as unread until they open it again.
- **Handles.** A page is known by the handle that `connect` returned. A handle from another installation, or from another `ChatSessions`, does not open, change or close anything.

## What the tests check

`test/postgres-channel-revocation.test.ts` uses a proof of its own with two installations. People join with invites, sign in with their keys, and change data through the chat's calls.

The reference scenario opens two pages for the member and one for another person in the channel.

- with access, the member and the other person page back, page back to a thread, read the thread, search and mark the channel read;
- after the member is taken out, the member gets the refusals and search results in the contract, the same events on both pages and an opening without the channel, while the other person goes on;
- after reconnecting (on PostgreSQL, after the database server restarts), the refusals and openings are the same again.

On PostgreSQL alone:

- With the listener held, a message is written, the member is taken out, the member signs in again on a third page, and two more messages are written. Nothing is delivered and nothing is unread for the member until the listener is released. Then the two pages that were already open get the message from before and the removal. The third page gets nothing. The other person gets every message in order. Every call about the channel is refused on all three pages, and the other person's calls work.
- When taking someone out fails in the middle of the transaction, nothing changes and no event is sent.
- When the member is let back in, the channel is not open on any page, also when the removal is delivered late. A conversation opened after coming back stays open when the late removal arrives. A refused opening, or one that failed in the database, never becomes the open conversation when another page closes.
- Paging back over ten messages written in the same millisecond does not split, skip or repeat any of them.
- Two installations use the same ids for the member, the channels and a message. Each key signs in only on its own installation. Taking the member out of the closed channel in one installation leaves them in the channel with the same id in the other installation. The open channel stays available in both. Events and pages of one installation never reach the other. A page handle of one installation does nothing in the other.
- A page closes while another page of the same person switches conversation. The cases cover a switch that succeeds, is refused, fails in the database or is overtaken by a later request on the same page. They also cover the person being taken out during the switch, the switching page closing, and a page cleared, or closed twice, while the close waits. A message sent to the closing page's conversation during the switch stays unread, also when the closing page asked for that conversation just before it closed. A message sent behind the switch is read in the new conversation. The conversation that the switching page leaves is never marked read. To keep the switch waiting, the tests hold the row lock of its conversation.
- The number of queries for each call stays the same with 200 more conversations.

## Query counts

The test measures each call before and after adding 200 closed channels. The starting count depends on which other tests have already created channels in the same installation. The query counts below stayed the same in both cases, excluding transaction control statements.

| Call | Queries for a channel member | Queries for a former member |
| --- | ---: | ---: |
| `olderMessages` | 7 | 3 |
| `threadMessages` | 5 | 4 |
| `searchMessages` | 5 | 5 |

A refused page request stops before reading messages. A thread request looks up its root to find the conversation, then checks access before reading replies. Neither request returns channel content to someone outside the channel.

To see the local query counts and median times for nine calls per case, run the measurement alone with Node.js 24 and Docker after `npm ci`.

```sh
POSTGRES_PROOF=1 npx vitest run test/postgres-channel-revocation.test.ts -t 'reads back in a fixed number of queries' --reporter=verbose
```

## Limits

- The tests here stand in for the server's event streams. `test/postgres-web-chat.test.ts` runs the same cycle through the web server's `/events`, `/rpc` and `/viewing`.
- The chat and the pages keep their state in the server's process, as on SQLite. One server runs each installation.
- A page connected while a batch waits does not get that batch. The page reads the same changes in its opening.
- A close that waits for another page's answers returns only after those answers arrive.
- Unread rows from before the person was taken out stay in the database, as on SQLite. They are not shown while the person is out. When the person is let back in, they count again, with the rest of the channel's history.
- A search reads up to 20,000 rows into Node to compare the words. That is more work on a large installation than the SQLite search, which compares in the database.
- Agents, labels, routines, set-aside channels and conversations between two people are not supported, as in the rest of the proof.
