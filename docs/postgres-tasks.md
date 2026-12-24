# The board's to-dos on PostgreSQL

On an installation whose data lives in PostgreSQL, each signed-in person keeps a list of to-dos on the board (Quadro). `PostgresTasks` in `src/core/postgres/tasks.ts` holds the rules. `serveTasks` in `src/server/postgres-tasks.ts` registers `tasks`, `saveTask`, `removeTask` and `startTask` on the chat's pages. PostgreSQL and SQLite share `Task` and `TaskInput` in `src/shared/types.ts` and the methods in `src/shared/rpc.ts`. Migration `0013_tasks.sql` creates `tasks` and `0023_task_channel.sql` indexes its destination.

A team's work goes on [the team's own board](postgres-team-board.md), which is apart from these private lists.

## Starting a to-do in a DM

Choose an agent and press Start. The server checks the signed-in person, their permission to post and call an agent privately, and whether they still see that agent. Without an AI service you can keep and edit the list.

`startTask({ id })` sends the title, notes and optional due date to the agent's DM. The date uses the installation language and UTC. The combined message must fit the agent input limit (4,000 characters by default). A refusal leaves the to-do intact.

`PostgresChat.startTask` uses the chat's message writer. A new DM, the message, its receipt, the reply request and removal of the to-do commit together. For an existing DM, the chat enters its turn and checks the task and the agent again. Only after commit does the caller's board refresh. Starting the same task again returns its DM while the caller can still see it. The receipt uses a reserved prefix and the task id so a retry works after restart. Creating a new to-do twice still creates two separate entries.

## Sending to a channel

A to-do goes to the agent's DM unless the person picks a channel. A channel can be picked when the person reads it, it is not between two people, it is not set aside, and the agent is fixed in it. `saveTask` checks every newly chosen destination. An edit of the title, notes or date keeps the existing destination.

`startTask({ id })` on such a to-do releases its first turn and comes back in the channel's own turn, with the channel's row locked. There it checks again, in this order: the person still reads the channel, it is a channel, it is not set aside, the agent is still fixed in it, the person may post, and the agent is still active and seen by them. Then it writes the person's own message, `@handle` followed by the title, notes and date, through the chat's single writer. The generated `@handle` stays in the channel. Only the title, notes and date count toward the agent input limit, just as in a DM. A mention typed by the person still counts. The chat checks the person's permission to call agents in a channel and queues a reply only from the assigned agent, identified by id. The message, its receipt, the agent's request and the removal of the to-do commit together. If the agent's request is not queued for any reason, the start is refused and nothing of it stays.

A refused start keeps the to-do and writes nothing anywhere. It never falls back to the DM. The answers are:

- A channel that is not there, one the person never read and one they were taken out of or hidden from: "That channel isn't available to you.". The same answer for all, so nothing is learned about a channel the person does not read.
- A channel set aside: the set-aside answer, to whoever still reads it.
- The agent taken out of the channel: "That agent isn’t in that channel.".
- The agent set aside or hidden from the person: "That agent is no longer on the team.".

A retry after the to-do went (another tab, a lost answer, a restart) returns the channel's id while the person still reads it, and "That task no longer exists." once they no longer do. A change of the channel at the same moment (people or agents) waits for the start or the start waits for it: either the message and its request are written and the to-do goes, or the start is refused and the to-do stays.

The board marks an unavailable destination on the card and in the panel. When the current channel is usable, a replacement agent must be in it to keep that destination. Selecting an agent outside the channel on the board switches the destination to the DM.

If the person lost access, the channel was set aside or the previous agent left it, reassignment keeps that channel. Even if a stale board sends an empty destination with the agent, switching to the DM requires a separate choice. The server checks the channel and the assigned agent again at start. The start picker lists only agents in the chosen channel. A mention in the title or notes remains visible in the message but never starts another agent.

### When a channel is deleted

Migration `0045_deleted_task_destination.sql` adds `tasks.deleted_conversation_id`. Before deleting a channel, the caller holds the exclusive administration lock and runs `preserveTaskDestination` in the deletion transaction. This moves the channel id from `conversation_id` to `deleted_conversation_id` on every affected to-do. The foreign key still protects live destinations. A check allows at most one of the two columns to contain an id. Two nulls mean the agent's DM.

The owner still receives the original `conversationId` on the board. An edit that omits the destination or repeats that id keeps the to-do blocked. Starting the to-do returns the usual unavailable-channel error and leaves it on the board.

A board that still shows the deleted channel may clear its destination automatically during reassignment. If a save supplies both `agentId` and an empty destination, the server keeps the deleted id, even on a retry. To clear it, pick an accessible channel with the assigned agent or select the DM in a separate edit that omits `agentId`.

## Following the work

The board follows the person's own requests in DMs and channels. A card opens the conversation and the thread of the reply. A reload includes pending work, open questions and approval requests even when newer messages filled the first page. Only requests the caller can still read and agents they can still see get cards. Finished work in the current message window stays under Done for the day. Stopping a reply keeps the request in the chat. The provider may still charge for a call it already received.

## Whose list it is

- A list belongs to its person alone. Every read and write names the caller as the owner. The owner of the installation and the admins read and change only their own to-dos, like everyone else.
- The server reads the caller again from the database by the id its sign-in found. A person who was removed is refused with "You may not do that.".
- An id that is not one of the caller's to-dos gets "That task no longer exists.". The answer is the same for an id that never existed, one that was removed, one that belongs to someone else and one from another installation. `removeTask` with such an id changes nothing and answers nothing.
- Each installation is its own database. The same person id in two installations names two separate lists.

## Saving a to-do

`saveTask({ task })` makes a to-do when `task.id` is unset or empty, and changes the caller's own to-do otherwise. It returns the to-do as saved.

- **Title**: required text. Control characters other than newlines are removed, whitespace runs become one space, and the text is trimmed and cut to 300 characters, as on SQLite. A title that ends up empty gets "Write what is to be done.".
- **Notes**: text, cleaned the same way and cut to 8,000 characters. `null` or empty text clears them.
- **Agent**: an agent the caller sees now and that is not set aside. Any other id gets "Pick one of the team's agents.". `null` or empty text clears it.
- **Where it goes**: the agent's DM when `conversationId` is unset, empty or `null`. Otherwise a channel, as in "Sending to a channel": one the caller does not read, or that is not there, gets "That channel isn't available to you."; a DM or a conversation between two people gets "Pick a channel, or leave it in the agent’s DM."; an agent not fixed in it gets "That agent isn’t in that channel.".
- **Due date**: milliseconds since the epoch, rounded, up to the last millisecond a `Date` holds. `0` or `null` clears it. A negative number, or a value that is not a number, is refused.
- **Position**: the to-do's place in the list, smallest first. A new to-do without a position goes on top: one less than the smallest position on the list, or `0` on an empty list. A page moves a to-do by sending a position between its neighbours. Positions beyond ±10^15, and values that are not finite numbers, are refused.
- An agent can [propose a to-do](postgres-agents.md#a-to-do-for-the-persons-board). It reaches the list only when the person approves it, by these same rules.
- A field left out keeps its value. The server sets `id`, `owner` and `createdAt`; values a page sends for them are ignored.
- A list holds at most 500 to-dos. A new one past that gets "There are too many already. Remove one first.".
- A shape that is not an object, a title that is not text and fields of the wrong type get "That request isn't valid.".

A refusal writes nothing and tells no page.

## Reading the list

`tasks()` returns the caller's to-dos in order: position, then creation time, then id. An agent the caller no longer sees, or one set aside, is left out of the to-do. The stored agent stays, and shows again if the caller sees the agent again.

## Pages and concurrency

- After a save, or a removal that removed something, commits, the caller's own pages get a `tasks` event and read their list again. No other person's pages hear of it.
- A person's writes take turns under an advisory lock on their id, taken after the shared administration lock. New to-dos made at the same moment each go on top of the other, the limit counts what committed, and an edit never brings back a to-do removed at the same time.

## Differences from SQLite

- A channel destination that can no longer be used refuses the start. SQLite sends the to-do to the agent's DM instead.
- A channel destination is checked when it or the agent changes, not on every edit. SQLite checks it on every save.
- A negative due date is refused. SQLite clears it.
- The list has a limit of 500 to-dos. SQLite has none.
- `tasks()` leaves out an agent the caller no longer sees. SQLite returns it.

## Tests

`test/postgres-tasks.test.ts` runs against real PostgreSQL servers in Docker, so it runs only with `POSTGRES_PROOF=1`:

```sh
npm run build
POSTGRES_PROOF=1 npx --no-install vitest run test/postgres-tasks.test.ts test/postgres-tasks-channel.test.ts test/postgres-web-board-ui.test.ts test/postgres-web-people.test.ts --maxWorkers=1
```

The browser test requires Playwright Chromium. It starts a task with a simulated service, reloads the board and stops the reply from the DM. The database tests cover concurrent starts, rollback, a retry after restart and isolation between people and installations. `test/postgres-tasks-channel.test.ts` covers channel destinations: what may be picked, a start in the channel from two tabs and after a restart, each way of losing the channel, a start whose agent request is not queued, a start racing a change of the channel's people or agents, and the DM default. `test/postgres-board-ui.test.tsx` runs without Docker and covers the board's destination picker and the unavailable state.

Six board cases in `test/postgres-tasks.test.ts` use two authenticated pages on a loopback HTTP server. They check saving, ordering, isolation between people, destinations, starting a task in a DM and removal through the server's RPC and event handlers. A fake service answers the task. These cases moved from the general test run to the PostgreSQL job, where SQLite is disabled.
