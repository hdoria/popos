# A team's board on PostgreSQL

On an installation whose data lives in PostgreSQL, every [team](postgres-teams.md) has a board: columns of its own and cards that say what is to be done, who is on it and by when. `PostgresTeamBoards` in `src/core/postgres/team-board.ts` holds the rules, `serveTeamBoards` in `src/server/postgres-team-board.ts` registers the methods, and `src/shared/team-board.ts` has the types and limits. Migration `0078_team_board.sql` creates `team_columns` and `team_cards` and gives the teams that already exist the three columns a new one starts with.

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

## Methods

- `teamBoards()` returns the id and name of each team whose board the caller sees.
- `teamBoard({ team })` returns the columns in order, the cards from top to bottom, everyone who sees the board and what the caller may do there (`cards`, or `columns` for that and the columns).
- `saveTeamCard({ team, card, was })` makes a card when `card.id` is unset, on top of `columnId` or of the first column. With an id, it changes only the fields sent; `null` clears one.
- `moveTeamCard({ team, id, column, before })` puts a card above `before`, or at the end of the column.
- `removeTeamCard({ team, id })` deletes a card.
- `setTeamColumns({ team, columns, was })` replaces the whole list of columns, in order. One without an id is new, and one without a name keeps the name it has.

After a change commits, the pages of everyone who sees the board hear `team_board` with the team's id and read it again. The event carries nothing of the card. A refused change tells no page anything.

A board holds up to 500 cards and 12 columns. A column's name has up to 40 characters. Titles, notes and dates follow the rules of [a person's to-dos](postgres-tasks.md#saving-a-to-do).

## Two people at once

Changes to one board wait for each other, on a lock of that board alone.

- **Places.** The server numbers the cards of a column again on each move. Two people moving the same card leave it in one place, the last one asked. If the card named in `before` left the column meanwhile, the moved card goes to the end.
- **Words.** A new title or new notes come with the ones they replace, in `was`. If those changed meanwhile, the save is refused with the code `changed` and nothing is written. The page keeps what was typed, shows what the card says now and asks which to keep.
- **Person and date.** The last choice stays.
- **Columns.** `was` has the columns as they were read. If any changed, the save is refused. A column with cards is never removed, even if the card arrived a moment before.

## On the page

The board (Quadro) has a list to go from "My board" to each team's. The address `#/board/team/<id>` opens one. A card is dragged with a mouse; on a phone or with a keyboard, open it and pick its column. The columns the team starts with show in each reader's language until someone renames them.

If the board can't be read, the page keeps the last one and offers to try again. If the person may no longer see it, the page says so and goes to their own board.

## Not here yet

Comments on a card, an agent as the person on it, and a link between a card and a thread come in the next parts of [#156](https://github.com/hdoria/popos/issues/156).

## Tests

```sh
npx vitest run test/team-board-ui.test.tsx
POSTGRES_PROOF=1 npx vitest run test/postgres-team-board.test.ts
```

The first draws the page over a made-up server. The second needs PostgreSQL 18 and covers who sees the board, leaving, suspension, removal, a deleted team, private to-dos, two people at once, refusals, limits, the migration of an installation that already has teams and the events. `npm run build && node scripts/screens.mjs team-board` draws the [screens](screens-harness.md).
