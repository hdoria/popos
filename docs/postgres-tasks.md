# The board's to-dos on PostgreSQL

On an installation whose data lives in PostgreSQL, each signed-in person keeps a list of to-dos on the board (Quadro). `PostgresTasks` in `src/core/postgres/tasks.ts` holds the rules. `serveTasks` in `src/server/postgres-tasks.ts` registers `tasks`, `saveTask`, `removeTask` and `startTask` on the chat's pages. The contract is the SQLite one: `Task` and `TaskInput` in `src/shared/types.ts`, and the methods in `src/shared/rpc.ts`. The table is `tasks` (migration `0013_tasks.sql`).

## Starting a to-do

Choose an agent and press Start. The server checks the signed-in person, their permission to post and call an agent privately, and whether they still see that agent. Without an AI service you can keep and edit the list.

`startTask({ id })` sends the title, notes and optional due date to the agent's DM. The date uses the installation language and UTC. The combined message must fit the agent input limit (4,000 characters by default). A refusal leaves the to-do intact.

`PostgresChat.startTask` uses the chat's message writer. A new DM, the message, its receipt, the reply request and removal of the to-do commit together. For an existing DM, the chat enters its turn and checks the task and the agent again. Only after commit does the caller's board refresh. Starting the same task again returns its DM while the caller can still see it. The receipt uses a reserved prefix and the task id so a retry works after restart. Creating a new to-do twice still creates two separate entries.

## Following the work

The board shows the person's agent replies for private requests in the current message window. On reload it reads the status for requests in the opening, in the same snapshot. A card opens the DM for decisions and cancellation. Finished and stopped work stays under Done for the current day. Cancelling a reply keeps the request in the chat. If a provider already received it, the call may still incur a charge.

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
- **Where it goes**: the agent's DM only. PostgreSQL keeps no agents in channels yet, so any `conversationId` that is not empty or `null` gets "This isn't available on this server yet.", whatever conversation it names.
- **Due date**: milliseconds since the epoch, rounded, up to the last millisecond a `Date` holds. `0` or `null` clears it. A negative number, or a value that is not a number, is refused.
- **Position**: the to-do's place in the list, smallest first. A new to-do without a position goes on top: one less than the smallest position on the list, or `0` on an empty list. A page moves a to-do by sending a position between its neighbours. Positions beyond ±10^15, and values that are not finite numbers, are refused.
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

- The destination is the agent's DM only. SQLite also takes a channel the agent is in.
- A negative due date is refused. SQLite clears it.
- The list has a limit of 500 to-dos. SQLite has none.
- `tasks()` leaves out an agent the caller no longer sees. SQLite returns it.

## Tests

`test/postgres-tasks.test.ts` runs against real PostgreSQL servers in Docker, so it runs only with `POSTGRES_PROOF=1`:

```sh
npm run build
POSTGRES_PROOF=1 npx --no-install vitest run test/postgres-tasks.test.ts test/postgres-web-board-ui.test.ts test/postgres-web-people.test.ts --maxWorkers=1
```

The browser test requires Playwright Chromium. It starts a task with a simulated service, reloads the board and stops the reply from the DM. The database tests cover concurrent starts, rollback, a retry after restart and isolation between people and installations.
