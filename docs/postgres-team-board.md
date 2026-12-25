# A team's board on PostgreSQL

On an installation whose data lives in PostgreSQL, every [team](postgres-teams.md) has a board: columns of its own and cards that say what is to be done, who is on it, by when, and what people say about it. `PostgresTeamBoards` in `src/core/postgres/team-board.ts` holds the rules, `serveTeamBoards` in `src/server/postgres-team-board.ts` registers the methods, and `src/shared/team-board.ts` has the types and limits. Migration `0078_team_board.sql` creates `team_columns` and `team_cards` and gives the teams that already exist the three columns a new one starts with. Migration `0084_team_card_comments.sql` adds `team_card_comments`.

It is apart from [each person's own to-dos](postgres-tasks.md). Those stay in `tasks`, private to their person, and no method here reads them.

## Who sees it

| Who | Sees the board, and adds, changes, moves and removes cards | Changes the columns |
| --- | --- | --- |
| A person in the team | yes | no |
| A manager of the team | yes | yes |
| The owner and admins | every team's | every team's |
| Anyone else | no | no |

The server decides on every call, from the database, inside the transaction that reads or writes. A person taken out of the team, suspended or removed loses the board at that moment. For a team that doesn't exist and one the person may not see, the answer is the same: "That board isn't available to you.".

A card is given only to someone who sees the board now. If they stop seeing it, the card stays without showing them, and shows them again if they come back. When a person's data is [deleted for good](postgres-person-exit.md), their name leaves the cards they were on and the ones they wrote. The cards stay with the team. Deleting the team deletes its board, and the window that asks says so.

## Comments

Whoever sees the board reads the comments of its cards and writes there. The server reads a comment through its card and a card through its team, so losing the board is losing its comments at that moment.

- **Changing** a comment is only for whoever wrote it. The owner and admins can't put words in someone else's mouth.
- **Deleting** one is for whoever wrote it, the team's managers, the owner and admins.
- **Someone who leaves** the team or the installation keeps their name on what they said, as in a channel, for whoever sees the board, and can no longer change it. If they come back, they can. When their data is deleted for good, the words stay with the team, without their name.
- **Deleting the card or the team** deletes its comments. A column with cards is never removed.
- **A restored backup** has the comments as they were at that moment: what was deleted or changed since [is back](backup.md#what-is-not-repeated).

A comment is plain text, up to 2,000 characters, and a card holds up to 200. One that doesn't fit is refused, never cut. Nothing of a card or its comments goes to the installation's history, and nobody is notified of a new one yet: the count on the card is what tells.

## Methods

- `teamBoards()` returns the id and name of each team whose board the caller sees.
- `teamBoard({ team, card })` returns the columns in order, the cards from top to bottom, everyone who sees the board and what the caller may do there (`cards`, or `columns` for that, the columns and deleting anyone's comment). Each card has how many comments it has, and no notes. The notes and the comments come in `open`, only for the card named in `card`, read in the same moment as the rest. If that card isn't on this board, there is no `open`.
- `saveTeamCard({ team, card, was })` makes a card when `card.id` is unset, on top of `columnId` or of the first column. With an id, it changes only the fields sent; `null` clears one.
- `moveTeamCard({ team, id, column, before })` puts a card above `before`, or at the end of the column.
- `removeTeamCard({ team, id })` deletes a card, with its comments.
- `saveTeamCardComment({ team, card, id, text, was })` adds a comment, or changes the caller's own when there is an `id`.
- `removeTeamCardComment({ team, card, id })` deletes one.
- `setTeamColumns({ team, columns, was })` replaces the whole list of columns, in order. One without an id is new, and one without a name keeps the name it has.

After a change commits, the pages of everyone who sees the board hear `team_board` with the team's id and read it again. The event carries nothing of the card. A refused change tells no page anything.

A board holds up to 500 cards and 12 columns. A column's name has up to 40 characters. Titles, notes and dates follow the rules of [a person's to-dos](postgres-tasks.md#saving-a-to-do).

## Two people at once

Changes to one board wait for each other, on a lock of that board alone.

- **Places.** The server numbers the cards of a column again on each move. Two people moving the same card leave it in one place, the last one asked. If the card named in `before` left the column meanwhile, the moved card goes to the end.
- **Words.** A new title or new notes come with the ones they replace, in `was`. If those changed meanwhile, the save is refused with the code `changed` and nothing is written. The page keeps what was typed, shows what the card says now and asks which to keep.
- **Person and date.** The last choice stays.
- **Comments.** Two people writing at once leave two comments. A changed one comes with the text it replaces, in `was`, so the same person on two screens doesn't write over themselves. If a comment is deleted while its author changes it, what they were writing stays in its place, and can go as a new comment.
- **Columns.** `was` has the columns as they were read. If any changed, the save is refused. A column with cards is never removed, even if the card arrived a moment before.

## On the page

The board (Quadro) has a list to go from "My board" to each team's. The address `#/board/team/<id>` opens one. A card is dragged with a mouse; on a phone or with a keyboard, open it and pick its column. The columns the team starts with show in each reader's language until someone renames them.

The notes and the comments of a card come when it opens. Until then its title and notes can't be written. A comment not sent yet, or one being changed, stays there if the card is closed, until the person leaves that board.

If the board can't be read, the page keeps the last one and offers to try again. If the person may no longer see it, the page says so and goes to their own board.

## Not here yet

An agent as the person on a card, a link between a card and a thread, and changing the order inside a column on a phone or with the keyboard come in the next parts of [#156](https://github.com/hdoria/popos/issues/156).

## Tests

```sh
npx vitest run test/team-board-ui.test.tsx
POSTGRES_PROOF=1 npx vitest run test/postgres-team-board.test.ts
```

The first draws the page over a made-up server. The second needs PostgreSQL 18 and covers who sees the board, who changes and deletes a comment, leaving, suspension, removal, a deleted team, private to-dos, two people at once, refusals, limits, the migration of an installation that already has teams and the events. `npm run build && node scripts/screens.mjs team-board` draws the [screens](screens-harness.md).
