// A team's board on PostgreSQL (docs/postgres-team-board.md): who sees it and
// changes it as people come and go, are suspended or removed; the person on a
// card losing the board; what is said on a card, and who changes or deletes it;
// two people at once on the same card and the same
// columns; refusals that write nothing and tell nothing; everyone's own to-dos
// kept out of it; and the pages told, only those that show the board, once a
// change commits. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  ADMINISTRATION_LOCK,
  PostgresAdministration,
} from "../src/core/postgres/administration";
import { formerNames } from "../src/core/postgres/former-names";
import { loadMigrations, migrate } from "../src/core/postgres/migrations";
import { PostgresPeople } from "../src/core/postgres/people";
import { Refusal } from "../src/core/postgres/refusal";
import { PostgresTasks } from "../src/core/postgres/tasks";
import { PostgresTeamBoards } from "../src/core/postgres/team-board";
import { PostgresTeams } from "../src/core/postgres/teams";
import { transaction } from "../src/core/postgres/transaction";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveTeamBoards } from "../src/server/postgres-team-board";
import { setLang } from "../src/shared/lang";
import { TEAM_BOARD_LIMITS } from "../src/shared/team-board";
import type {
  TeamBoard,
  TeamCard,
  TeamCardComment,
} from "../src/shared/team-board";
import { openPage, waitFor } from "./helpers/postgres-page";
import type { Page } from "./helpers/postgres-page";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  scratchDatabase,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const { owner } = FIXTURE;
const UNAVAILABLE = "That board isn't available to you.";
const CARD_GONE = "That card no longer exists.";
const COLUMN_GONE = "That column no longer exists.";
const COMMENT_GONE = "That comment no longer exists.";
const NOT_YOURS = "Only whoever wrote a comment can change it.";
const NOT_YOURS_TO_DELETE =
  "Only whoever wrote a comment or manages this team can delete it.";
const CHANGED =
  "Someone else changed this while you were editing. Close it and look again before saving.";
const INVALID = "That request isn't valid.";

const why = async (asked: Promise<unknown>): Promise<string> => {
  try {
    await asked;
  } catch (error) {
    if (error instanceof Refusal) {
      return error.message;
    }
    throw error;
  }
  return "done";
};

// The boards this page was told about.
const heard = (page: Page): string[] =>
  page
    .events()
    .flatMap((event) => (event.type === "team_board" ? [event.id] : []));

const titles = (board: TeamBoard, column: number): string[] =>
  board.cards
    .filter((card) => card.columnId === board.columns[column]?.id)
    .map((card) => card.title);

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a team's board on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    // The migration credentials, for looking from outside the application.
    let outside: Pool;
    let pool: Pool;
    let admin: PostgresAdministration;
    let teams: PostgresTeams;
    let boards: PostgresTeamBoards;
    let tasks: PostgresTasks;
    let count = 0;
    let arrivals = 0;

    const newcomer = async (
      name: string,
      role: "admin" | "member" = "member"
    ): Promise<string> => {
      arrivals += 1;
      const { code } = await admin.createInvite(owner, { role });
      const joined = await new PostgresPeople(pool).join(
        code,
        `${name} ${arrivals}`
      );
      if ("error" in joined) {
        throw new Error(joined.error);
      }
      return joined.person.id;
    };
    const teamOf = async (...people: string[]): Promise<string> => {
      count += 1;
      const { team } = await teams.createTeam(owner, { name: `Time ${count}` });
      await teams.setPeople(owner, team.id, { add: people, remove: [] });
      return team.id;
    };
    const add = async (
      who: string,
      team: string,
      card: Record<string, unknown>
    ): Promise<TeamCard> => {
      const { result } = await boards.saveCard(who, { card, team });
      return result;
    };
    const comment = async (
      who: string,
      team: string,
      card: string,
      text: string
    ): Promise<TeamCardComment> => {
      const { result } = await boards.saveComment(who, { card, team, text });
      return result;
    };
    // What is said on a card, as its reader finds it.
    const saidOn = async (
      who: string,
      team: string,
      card: string
    ): Promise<TeamCardComment[] | undefined> => {
      const { open } = await boards.board(who, team, card);
      return open?.comments;
    };
    // Whose names a page gets, of those who no longer have access.
    const namesFor = async (
      id: string,
      role: "member" | "owner" = "member"
    ): Promise<string[]> => {
      const viewer = { about: "", id, name: "", role };
      const former = await transaction(
        pool,
        async (c) => await formerNames(c, [viewer], owner)
      );
      return former(viewer).map((p) => p.id);
    };
    const written = async (): Promise<string> => {
      const { rows: cards } = await outside.query(
        "SELECT * FROM team_cards ORDER BY id"
      );
      const { rows: columns } = await outside.query(
        "SELECT * FROM team_columns ORDER BY id"
      );
      const { rows: comments } = await outside.query(
        "SELECT * FROM team_card_comments ORDER BY id"
      );
      return JSON.stringify([cards, columns, comments]);
    };

    beforeAll(async () => {
      setLang("en");
      root = path.join(
        mkdtempSync(path.join(tmpdir(), "pg-team-board-")),
        "proof"
      );
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("no installation");
      }
      alpha = first;
      outside = new Pool(connection(alpha, "admin"));
      outside.on("error", () => {
        // The server stops before this pool ends.
      });
      pool = await startInstallation(alpha);
      admin = new PostgresAdministration(pool);
      teams = new PostgresTeams(pool);
      boards = new PostgresTeamBoards(pool);
      tasks = new PostgresTasks(pool);
    }, 300_000);

    afterAll(async () => {
      await pool.end();
      await outside.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("starts with three columns and keeps the cards its people add, change, move and remove", async () => {
      const [ana, bia] = [await newcomer("Ana"), await newcomer("Bia")];
      const team = await teamOf(ana, bia);
      const empty = await boards.board(ana, team);
      expect(empty).toMatchObject({
        cards: [],
        columns: [
          { starting: "todo" },
          { starting: "doing" },
          { starting: "done" },
        ],
        id: team,
        right: "cards",
      });
      expect(
        empty.columns.every((column) => column.name === undefined)
      ).toBeTruthy();
      const [todo, doing, done] = empty.columns.map(({ id }) => id);

      const first = await add(ana, team, {
        dueAt: 1_800_000_000_000.4,
        notes: " Ver valores\ncom calma ",
        personId: bia,
        title: "  Revisar\nproposta ",
      });
      expect(first).toMatchObject({
        columnId: todo,
        createdBy: ana,
        dueAt: 1_800_000_000_000,
        notes: "Ver valores\ncom calma",
        personId: bia,
        title: "Revisar proposta",
      });
      await add(bia, team, { columnId: doing, title: "Ligar" });
      await add(bia, team, { title: "Mandar" });
      expect(titles(await boards.board(ana, team), 0)).toStrictEqual([
        "Mandar",
        "Revisar proposta",
      ]);

      // Fields left out stay; null clears; the words replace the ones read.
      const { result: kept } = await boards.saveCard(bia, {
        card: { id: first.id, title: "Revisar" },
        team,
        was: { title: "Revisar proposta" },
      });
      expect(kept).toStrictEqual({ ...first, title: "Revisar" });
      const { result: cleared } = await boards.saveCard(bia, {
        card: { dueAt: null, id: first.id, notes: null, personId: null },
        team,
        was: { notes: first.notes },
      });
      expect(cleared).toStrictEqual({
        columnId: todo,
        createdAt: first.createdAt,
        createdBy: ana,
        id: first.id,
        title: "Revisar",
      });

      const place = async (column: unknown, before?: string): Promise<void> => {
        await boards.moveCard(ana, { before, column, id: first.id, team });
      };
      const { cards } = await boards.board(ana, team);
      const calls = cards.find((card) => card.title === "Ligar")?.id;
      await place(doing, calls);
      expect(titles(await boards.board(ana, team), 1)).toStrictEqual([
        "Revisar",
        "Ligar",
      ]);
      await place(doing);
      expect(titles(await boards.board(ana, team), 1)).toStrictEqual([
        "Ligar",
        "Revisar",
      ]);
      // The card it was to go above is no longer in that column.
      await place(done, calls);
      const moved = await boards.board(bia, team);
      expect([0, 1, 2].map((column) => titles(moved, column))).toStrictEqual([
        ["Mandar"],
        ["Ligar"],
        ["Revisar"],
      ]);
      await boards.removeCard(bia, { id: first.id, team });
      await expect(
        why(boards.removeCard(bia, { id: first.id, team }))
      ).resolves.toBe(CARD_GONE);
      const { cards: left } = await boards.board(ana, team);
      expect(left).toHaveLength(2);
    });

    it("opens to the team's people, the owner and administrators, and to no one else", async () => {
      const [ana, outsider, boss, keeper] = [
        await newcomer("Ana"),
        await newcomer("Fora"),
        await newcomer("Caio", "admin"),
        await newcomer("Duda"),
      ];
      const team = await teamOf(ana);
      const other = await teamOf(outsider);
      const { role } = await admin.createRole(owner, {
        name: "Gente",
        permissions: ["manage_members"],
      });
      await admin.setPersonRoles(owner, keeper, [role.id]);
      const card = await add(ana, team, { title: "Só do time" });
      const said = await comment(ana, team, card.id, "Entre nós");
      const { columns } = await boards.board(ana, team);
      const before = await written();

      // Whoever administers people sees teams there, never their work.
      for (const who of [outsider, keeper, "person-never"]) {
        for (const at of [team, "team-never", "", 7]) {
          const asks = [
            boards.board(who, at),
            boards.board(who, at, card.id),
            boards.saveComment(who, { card: card.id, team: at, text: "Oi" }),
            boards.saveComment(who, {
              card: card.id,
              id: said.id,
              team: at,
              text: "Oi",
              was: said.text,
            }),
            boards.removeComment(who, {
              card: card.id,
              id: said.id,
              team: at,
            }),
            boards.saveCard(who, { card: { title: "Entrou" }, team: at }),
            boards.moveCard(who, {
              column: columns[1]?.id,
              id: card.id,
              team: at,
            }),
            boards.removeCard(who, { id: card.id, team: at }),
            boards.setColumns(who, {
              columns: [{ name: "Minha" }],
              team: at,
              was: columns,
            }),
          ];
          await expect(Promise.all(asks.map(why))).resolves.toStrictEqual(
            asks.map(() => UNAVAILABLE)
          );
        }
      }
      await expect(boards.boards(outsider)).resolves.toMatchObject([
        { id: other },
      ]);
      await expect(boards.boards(keeper)).resolves.toStrictEqual([]);
      await expect(boards.boards("person-never")).resolves.toStrictEqual([]);

      // A card, a column or a neighbour of another team is not there.
      const theirs = await boards.board(outsider, other, card.id);
      expect(theirs.open).toBeUndefined();
      const own = await add(outsider, other, { title: "Do outro time" });
      const elsewhere = [
        { card: card.id, team: other },
        { card: own.id, team: other },
      ];
      const untouched = await written();
      for (const at of elsewhere) {
        const gone = at.card === own.id ? COMMENT_GONE : CARD_GONE;
        await expect(
          Promise.all([
            why(
              boards.saveComment(outsider, {
                ...at,
                id: said.id,
                text: "Trocado",
                was: said.text,
              })
            ),
            why(boards.removeComment(outsider, { ...at, id: said.id })),
          ])
        ).resolves.toStrictEqual([gone, gone]);
      }
      await expect(
        why(
          boards.saveComment(outsider, {
            card: card.id,
            team: other,
            text: "De fora",
          })
        )
      ).resolves.toBe(CARD_GONE);
      await expect(written()).resolves.toBe(untouched);
      await boards.removeCard(outsider, { id: own.id, team: other });
      await expect(
        Promise.all(
          [
            boards.removeCard(outsider, { id: card.id, team: other }),
            boards.saveCard(outsider, {
              card: { id: card.id, title: "Tomado" },
              team: other,
              was: { title: card.title },
            }),
            boards.moveCard(outsider, {
              column: theirs.columns[0]?.id,
              id: card.id,
              team: other,
            }),
            boards.saveCard(outsider, {
              card: { columnId: card.columnId, title: "No outro" },
              team: other,
            }),
            boards.moveCard(ana, {
              column: theirs.columns[0]?.id,
              id: card.id,
              team,
            }),
          ].map(why)
        )
      ).resolves.toStrictEqual([
        CARD_GONE,
        CARD_GONE,
        CARD_GONE,
        COLUMN_GONE,
        COLUMN_GONE,
      ]);
      await expect(written()).resolves.toBe(before);

      for (const who of [owner, boss]) {
        const board = await boards.board(who, team);
        expect(board.right).toBe("columns");
        expect(board.people).toStrictEqual(
          expect.arrayContaining([ana, owner, boss])
        );
        expect(board.people).not.toContain(outsider);
        expect(board.people).not.toContain(keeper);
        const list = await boards.boards(who);
        expect(list.map(({ id }) => id)).toStrictEqual(
          expect.arrayContaining([team, other])
        );
        await add(who, team, { title: `De ${who}` });
        await expect(saidOn(who, team, card.id)).resolves.toStrictEqual([said]);
      }
    });

    it("keeps what people say on a card, in order, and counts it on the board", async () => {
      const [ana, bia] = [await newcomer("Ana"), await newcomer("Bia")];
      const team = await teamOf(ana, bia);
      const card = await add(ana, team, {
        notes: "Só com ele aberto",
        title: "Proposta",
      });
      const quiet = await add(ana, team, { title: "Sem conversa" });
      await expect(saidOn(ana, team, card.id)).resolves.toStrictEqual([]);
      const { result: first } = await boards.saveComment(
        ana,
        {
          card: card.id,
          team,
          text: "  Falta o valor.\r\n\u0007<b>Alguém vê?</b> ",
        },
        1000
      );
      expect(first).toStrictEqual({
        createdAt: 1000,
        id: first.id,
        personId: ana,
        text: "Falta o valor.\n<b>Alguém vê?</b>",
      });
      const { result: second } = await boards.saveComment(
        bia,
        { card: card.id, team, text: "Eu vejo" },
        2000
      );

      const board = await boards.board(bia, team, card.id);
      expect(board.open).toStrictEqual({
        comments: [first, second],
        id: card.id,
        notes: "Só com ele aberto",
      });
      const { notes: _, ...listed } = card;
      // The notes and the words come only with the card that is open.
      expect(board.cards).toStrictEqual([quiet, { ...listed, comments: 2 }]);
      const closed = await boards.board(bia, team);
      expect(closed.open).toBeUndefined();
      expect(JSON.stringify(closed)).not.toMatch(/Só com|valor|vejo/u);
      for (const missing of ["card-never", "", 7, null, "x\0y"]) {
        const { open } = await boards.board(bia, team, missing);
        expect(open).toBeUndefined();
      }

      const { result: changed } = await boards.saveComment(
        bia,
        {
          card: card.id,
          id: second.id,
          team,
          text: "Eu vejo hoje",
          was: "Eu vejo",
        },
        3000
      );
      expect(changed).toStrictEqual({
        ...second,
        editedAt: 3000,
        text: "Eu vejo hoje",
      });
      // The same words again are no change.
      const { result: same } = await boards.saveComment(
        bia,
        { card: card.id, id: second.id, team, text: " Eu vejo hoje " },
        4000
      );
      expect(same).toStrictEqual(changed);
      await expect(saidOn(ana, team, card.id)).resolves.toStrictEqual([
        first,
        changed,
      ]);
      await boards.removeComment(ana, { card: card.id, id: first.id, team });
      await expect(
        why(boards.removeComment(ana, { card: card.id, id: first.id, team }))
      ).resolves.toBe(COMMENT_GONE);
      await expect(saidOn(ana, team, card.id)).resolves.toStrictEqual([
        changed,
      ]);
      // Nothing of a card or its comments goes to the installation's history.
      const { rows } = await outside.query(
        "SELECT FROM activity WHERE activity::text ~ $1",
        [`valor|vejo|${card.id}|${first.id}|${second.id}`]
      );
      expect(rows).toHaveLength(0);
    });

    it("lets only its writer change a comment, and only them or whoever manages the team delete it", async () => {
      const [ana, bia, gestora, boss] = [
        await newcomer("Ana"),
        await newcomer("Bia"),
        await newcomer("Gil"),
        await newcomer("Caio", "admin"),
      ];
      const team = await teamOf(ana, bia, gestora);
      await teams.setManagers(owner, team, { add: [gestora], remove: [] });
      const card = await add(ana, team, { title: "Proposta" });
      const other = await add(ana, team, { title: "Outro cartão" });
      const said: TeamCardComment[] = [];
      for (const text of ["Um", "Dois", "Três", "Quatro"]) {
        said.push(await comment(ana, team, card.id, text));
      }
      const [one, two, three, four] = said.map(({ id }) => id);
      const before = await written();
      for (const who of [bia, gestora, boss, owner]) {
        await expect(
          why(
            boards.saveComment(who, {
              card: card.id,
              id: one,
              team,
              text: "Na boca dela",
              was: "Um",
            })
          )
        ).resolves.toBe(NOT_YOURS);
      }
      await expect(
        why(boards.removeComment(bia, { card: card.id, id: one, team }))
      ).resolves.toBe(NOT_YOURS_TO_DELETE);
      // Through another card of the same board it is not there, not even for her.
      await expect(
        why(boards.removeComment(ana, { card: other.id, id: one, team }))
      ).resolves.toBe(COMMENT_GONE);
      await expect(
        why(
          boards.saveComment(ana, {
            card: other.id,
            id: one,
            team,
            text: "Pelo outro",
            was: "Um",
          })
        )
      ).resolves.toBe(COMMENT_GONE);
      await expect(written()).resolves.toBe(before);
      for (const [who, id] of [
        [gestora, one],
        [boss, two],
        [owner, three],
        [ana, four],
      ] as const) {
        await boards.removeComment(who, { card: card.id, id, team });
      }
      await expect(saidOn(ana, team, card.id)).resolves.toStrictEqual([]);
    });

    it("keeps a comment when its writer goes, under their name until they are erased for good", async () => {
      const [ana, bia, dani] = [
        await newcomer("Ana"),
        await newcomer("Bia"),
        await newcomer("Dani"),
      ];
      const team = await teamOf(ana, bia, dani);
      const card = await add(ana, team, { title: "Proposta" });
      const hers = await comment(bia, team, card.id, "Da Bia");
      const last = await comment(dani, team, card.id, "Da Dani");
      const change = async (): Promise<string> =>
        await why(
          boards.saveComment(bia, {
            card: card.id,
            id: hers.id,
            team,
            text: "Ainda da Bia",
            was: "Da Bia",
          })
        );
      await teams.setPeople(owner, team, { add: [], remove: [bia] });
      await admin.removePerson(owner, dani);
      for (const [who, id] of [
        [bia, hers.id],
        [dani, last.id],
      ] as const) {
        await expect(why(saidOn(who, team, card.id))).resolves.toBe(
          UNAVAILABLE
        );
        await expect(why(comment(who, team, card.id, "Depois"))).resolves.toBe(
          UNAVAILABLE
        );
        await expect(
          why(boards.removeComment(who, { card: card.id, id, team }))
        ).resolves.toBe(UNAVAILABLE);
      }
      await expect(change()).resolves.toBe(UNAVAILABLE);
      await expect(saidOn(ana, team, card.id)).resolves.toStrictEqual([
        hers,
        last,
      ]);
      // The name goes to whoever sees the board, and to no one else.
      await expect(namesFor(ana)).resolves.toContain(dani);
      await expect(namesFor(owner, "owner")).resolves.toContain(dani);
      await expect(namesFor(bia)).resolves.not.toContain(dani);
      await expect(namesFor(ana)).resolves.not.toContain(bia);
      // Back in the team, her words are hers again.
      await teams.setPeople(owner, team, { add: [bia], remove: [] });
      await expect(change()).resolves.toBe("done");

      await admin.purgePerson(owner, dani);
      await expect(namesFor(ana)).resolves.not.toContain(dani);
      const { personId: _, ...nameless } = last;
      const after = await saidOn(ana, team, card.id);
      expect(after?.at(-1)).toStrictEqual(nameless);
      // With no writer left, whoever manages the team may still take it away.
      const lone = { card: card.id, id: last.id, team };
      await expect(
        why(boards.saveComment(owner, { ...lone, text: "De ninguém" }))
      ).resolves.toBe(NOT_YOURS);
      await expect(why(boards.removeComment(ana, lone))).resolves.toBe(
        NOT_YOURS_TO_DELETE
      );
      await expect(why(boards.removeComment(owner, lone))).resolves.toBe(
        "done"
      );
    });

    it("closes to whoever leaves the team, is suspended or is removed, and takes them off its cards", async () => {
      const [ana, bia, caio, dani] = [
        await newcomer("Ana"),
        await newcomer("Bia"),
        await newcomer("Caio"),
        await newcomer("Dani"),
      ];
      const team = await teamOf(ana, bia, caio, dani);
      const personOn = async (id: string): Promise<string | undefined> => {
        const { cards } = await boards.board(ana, team);
        return cards.find((card) => card.id === id)?.personId;
      };
      const hers = await add(bia, team, { personId: bia, title: "Da Bia" });
      const his = await add(caio, team, { personId: caio, title: "Do Caio" });
      const last = await add(dani, team, { personId: dani, title: "Da Dani" });

      await teams.setPeople(owner, team, { add: [], remove: [bia] });
      await admin.suspendPerson(owner, caio);
      await admin.removePerson(owner, dani);
      for (const [who, card] of [
        [bia, hers],
        [caio, his],
        [dani, last],
      ] as const) {
        await expect(why(boards.board(who, team))).resolves.toBe(UNAVAILABLE);
        await expect(
          why(boards.saveCard(who, { card: { title: "Depois" }, team }))
        ).resolves.toBe(UNAVAILABLE);
        await expect(boards.boards(who)).resolves.toStrictEqual([]);
        await expect(personOn(card.id)).resolves.toBeUndefined();
        // And no one gives them another.
        await expect(
          why(
            boards.saveCard(ana, {
              card: { personId: who, title: "Pra quem saiu" },
              team,
            })
          )
        ).resolves.toBe("Pick someone who sees this board.");
      }
      const { people } = await boards.board(ana, team);
      expect(people).not.toStrictEqual(expect.arrayContaining([bia]));
      // The cards they added keep their names, suspended and removed alike, for
      // whoever sees the board.
      await expect(namesFor(ana)).resolves.toStrictEqual(
        expect.arrayContaining([caio, dani])
      );
      const elsewhere = await namesFor(await newcomer("Edu"));
      expect(elsewhere).not.toContain(caio);
      expect(elsewhere).not.toContain(dani);

      // Changing something else keeps who was on it, for when they are back.
      await boards.saveCard(ana, {
        card: { id: hers.id, title: "Ainda da Bia" },
        team,
        was: { title: "Da Bia" },
      });
      await teams.setPeople(owner, team, { add: [bia], remove: [] });
      await expect(personOn(hers.id)).resolves.toBe(bia);
      // Taken off by hand meanwhile, they are not.
      await boards.saveCard(ana, {
        card: { id: his.id, personId: null },
        team,
      });
      await admin.reactivatePerson(owner, caio);
      await expect(personOn(his.id)).resolves.toBeUndefined();

      // Erased for good: the cards stay, without them.
      await admin.purgePerson(owner, dani);
      const { rows } = await outside.query(
        "SELECT title, person_id, created_by FROM team_cards WHERE id = $1",
        [last.id]
      );
      expect(rows).toStrictEqual([
        { created_by: null, person_id: null, title: "Da Dani" },
      ]);
    });

    it("waits for someone being taken out of the team, and then sees them gone", async () => {
      const [ana, bia] = [await newcomer("Ana"), await newcomer("Bia")];
      const team = await teamOf(ana, bia);
      const card = await add(ana, team, { title: "Como estava" });
      const holder = await outside.connect();
      try {
        // As administration.ts changes who is on a team, not yet committed.
        await holder.query("BEGIN");
        await holder.query("SELECT pg_advisory_xact_lock($1)", [
          ADMINISTRATION_LOCK,
        ]);
        await holder.query(
          "DELETE FROM team_people WHERE team_id = $1 AND person_id = $2",
          [team, bia]
        );
        const asked = Promise.all([
          why(boards.saveCard(bia, { card: { title: "Tarde" }, team })),
          why(boards.removeCard(bia, { id: card.id, team })),
          why(
            boards.saveCard(ana, { card: { id: card.id, personId: bia }, team })
          ),
          why(comment(bia, team, card.id, "Tarde")),
        ]);
        await vi.waitFor(async () => {
          const { rowCount } = await outside.query(
            "SELECT FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
          );
          expect(rowCount).toBe(4);
        });
        await holder.query("COMMIT");
        await expect(asked).resolves.toStrictEqual([
          UNAVAILABLE,
          UNAVAILABLE,
          "Pick someone who sees this board.",
          UNAVAILABLE,
        ]);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      const { cards } = await boards.board(ana, team);
      expect(cards).toStrictEqual([card]);
    });

    it("goes with its team, cards and all, and leaves the others as they were", async () => {
      const ana = await newcomer("Ana");
      const [team, other] = [await teamOf(ana), await teamOf(ana)];
      const goes = await add(ana, team, { title: "Vai junto" });
      const stays = await add(ana, other, { title: "Fica" });
      const gone = await comment(ana, team, goes.id, "Vai também");
      const kept = await comment(ana, other, stays.id, "Fica também");
      // A card deleted takes what was said on it, and nothing else.
      const early = await add(ana, other, { title: "Sai antes" });
      const said = await comment(ana, other, early.id, "Sai com ele");
      await boards.removeCard(ana, { id: early.id, team: other });
      await teams.deleteTeam(owner, team);
      await expect(why(boards.board(ana, team))).resolves.toBe(UNAVAILABLE);
      await expect(why(boards.board(owner, team))).resolves.toBe(UNAVAILABLE);
      await expect(
        why(boards.saveCard(ana, { card: { title: "Tarde" }, team }))
      ).resolves.toBe(UNAVAILABLE);
      const { rows } = await outside.query(
        "SELECT id FROM team_columns WHERE team_id = $1 UNION ALL SELECT id FROM team_cards WHERE team_id = $1",
        [team]
      );
      expect(rows).toStrictEqual([]);
      const { rows: left } = await outside.query(
        "SELECT id FROM team_card_comments WHERE id = ANY ($1)",
        [[gone.id, said.id, kept.id]]
      );
      expect(left).toStrictEqual([{ id: kept.id }]);
      const { cards } = await boards.board(ana, other);
      expect(cards).toStrictEqual([{ ...stays, comments: 1 }]);
    });

    it("never shows anyone's own to-dos, not even to the owner", async () => {
      const [ana, boss] = [
        await newcomer("Ana"),
        await newcomer("Caio", "admin"),
      ];
      const team = await teamOf(ana);
      const own = await tasks.save(ana, { title: "Consulta reservada" });
      for (const who of [ana, boss, owner]) {
        const seen = JSON.stringify([
          await boards.board(who, team),
          await boards.boards(who),
        ]);
        expect(seen).not.toContain("reservada");
        await expect(
          why(boards.removeCard(who, { id: own.id, team }))
        ).resolves.toBe(CARD_GONE);
      }
      // Nor does a card of the team reach anyone's own list.
      const card = await add(ana, team, { personId: ana, title: "Do time" });
      await expect(tasks.list(ana)).resolves.toStrictEqual([own]);
      await expect(tasks.remove(ana, card.id)).resolves.toBeFalsy();
    });

    it("leaves a card in one place when two people move it, delete it or fill a column at once", async () => {
      const [ana, bia] = [await newcomer("Ana"), await newcomer("Bia")];
      const team = await teamOf(ana, bia);
      const { columns } = await boards.board(ana, team);
      const [todo, doing, done] = columns.map(({ id }) => id);
      const cards: TeamCard[] = [];
      for (const n of [1, 2, 3, 4, 5, 6]) {
        cards.push(await add(ana, team, { title: `Cartão ${n}` }));
      }
      const [first] = cards;
      if (first === undefined) {
        throw new Error("no card");
      }
      for (let round = 0; round < 8; round += 1) {
        const before = cards[(round % 5) + 1]?.id;
        await Promise.all([
          boards.moveCard(ana, { column: doing, id: first.id, team }),
          boards.moveCard(bia, { before, column: todo, id: first.id, team }),
          boards.moveCard(owner, { before, column: done, id: first.id, team }),
        ]);
        const { rows } = await outside.query<{
          column_id: string;
          id: string;
          position: number;
        }>(
          "SELECT id, column_id, position FROM team_cards WHERE team_id = $1",
          [team]
        );
        expect(rows).toHaveLength(6);
        expect(new Set(rows.map((row) => row.id)).size).toBe(6);
        const places = rows.map((row) => `${row.column_id} ${row.position}`);
        expect(new Set(places).size).toBe(6);
      }

      const [moved, removed] = await Promise.all([
        why(boards.moveCard(ana, { column: done, id: first.id, team })),
        why(boards.removeCard(bia, { id: first.id, team })),
      ]);
      expect(removed).toBe("done");
      expect(["done", CARD_GONE]).toContain(moved);
      const after = await boards.board(ana, team);
      expect(after.cards).toHaveLength(5);

      // Something said on a card while it is deleted: it goes along, or is refused.
      const [spoken] = cards.slice(-1);
      const talk = await Promise.all([
        why(comment(ana, team, spoken?.id ?? "", "Espera")),
        why(boards.removeCard(bia, { id: spoken?.id, team })),
        why(comment(bia, team, spoken?.id ?? "", "Espera também")),
      ]);
      expect(talk[1]).toBe("done");
      expect(
        talk.every((answer) => ["done", CARD_GONE].includes(answer))
      ).toBeTruthy();
      const { rows: orphans } = await outside.query(
        "SELECT FROM team_card_comments WHERE card_id = $1",
        [spoken?.id]
      );
      expect(orphans).toHaveLength(0);
      cards.push(await add(ana, team, { title: "No lugar dele" }));

      // A column that goes while a card comes in: one of them is refused.
      const [out, into] = await Promise.all([
        why(
          boards.setColumns(owner, {
            columns: [{ id: todo }, { id: doing }],
            team,
            was: columns,
          })
        ),
        why(boards.moveCard(ana, { column: done, id: cards[1]?.id, team })),
      ]);
      expect([
        ["done", COLUMN_GONE],
        ["Only an empty column can be removed. Move its cards first.", "done"],
      ]).toContainEqual([out, into]);
      const { cards: held } = await boards.board(ana, team);
      expect(held).toHaveLength(5);
    });

    it("refuses words and columns that changed since they were read, and keeps the newer ones", async () => {
      const [ana, bia] = [await newcomer("Ana"), await newcomer("Bia")];
      const team = await teamOf(ana, bia);
      await teams.setManagers(owner, team, { add: [bia], remove: [] });
      const card = await add(ana, team, { notes: "Um", title: "Título" });
      const save = async (
        who: string,
        words: Record<string, unknown>
      ): Promise<string> =>
        await why(
          boards.saveCard(who, {
            card: { id: card.id, ...words },
            team,
            was: { notes: "Um", title: "Título" },
          })
        );
      const both = await Promise.all([
        save(ana, { title: "Da Ana" }),
        save(bia, { title: "Da Bia" }),
      ]);
      expect(both.toSorted()).toStrictEqual([CHANGED, "done"].toSorted());
      // The other field did not change, and the same word twice is no conflict.
      await expect(save(bia, { notes: "Dois" })).resolves.toBe("done");
      await expect(save(bia, { notes: "Dois" })).resolves.toBe("done");
      await expect(save(ana, { notes: "Três" })).resolves.toBe(CHANGED);
      // Sent without what was read there, it is refused too.
      await expect(
        why(
          boards.saveCard(ana, { card: { id: card.id, title: "Cega" }, team })
        )
      ).resolves.toBe(CHANGED);

      // A page has an empty field where there are no notes: that is what it read.
      const bare = await add(ana, team, { title: "Sem detalhes" });
      const was = { notes: "", title: bare.title };
      const detail = async (notes: string): Promise<string> =>
        await why(
          boards.saveCard(ana, { card: { id: bare.id, notes }, team, was })
        );
      await expect(detail("Primeiros")).resolves.toBe("done");
      await expect(detail("Outros")).resolves.toBe(CHANGED);
      await boards.removeCard(ana, { id: bare.id, team });

      // One person changing the same comment on two screens.
      const said = await comment(ana, team, card.id, "Um");
      const reword = async (text: string, before?: string): Promise<string> =>
        await why(
          boards.saveComment(ana, {
            card: card.id,
            id: said.id,
            team,
            text,
            was: before,
          })
        );
      const screens = await Promise.all([
        reword("Pelo celular", "Um"),
        reword("Pelo computador", "Um"),
      ]);
      expect(screens.toSorted()).toStrictEqual([CHANGED, "done"].toSorted());
      await expect(reword("Às cegas")).resolves.toBe(CHANGED);

      const board = await boards.board(bia, team, card.id);
      expect(board.right).toBe("columns");
      expect(board.open).toMatchObject({ notes: "Dois" });
      const [todo, doing, done] = board.columns;
      const { result: columns } = await boards.setColumns(bia, {
        columns: [
          { id: done?.id },
          { name: "  Em \n revisão " },
          { id: todo?.id, name: "Entrada" },
        ],
        team,
        was: board.columns,
      });
      expect(columns).toStrictEqual([
        done,
        { id: columns[1]?.id, name: "Em revisão" },
        { ...todo, name: "Entrada" },
      ]);
      const now = await boards.board(ana, team);
      expect(now.columns).toStrictEqual(columns);
      expect(now.cards).toMatchObject([{ columnId: todo?.id }]);
      for (const read of [
        board.columns,
        [...columns].toReversed(),
        [{ ...done, name: "Outra" }, ...columns.slice(1)],
        "colunas",
      ]) {
        await expect(
          why(
            boards.setColumns(bia, {
              columns: [{ id: doing?.id }],
              team,
              was: read,
            })
          )
        ).resolves.toBe(CHANGED);
      }
      await expect(
        why(boards.setColumns(ana, { columns, team, was: columns }))
      ).resolves.toBe("Only whoever manages this team changes its columns.");
    });

    it("refuses what it can't keep and writes nothing, and holds up to the last of each limit", async () => {
      const [ana, out] = [await newcomer("Ana"), await newcomer("Fora")];
      const team = await teamOf(ana);
      const card = await add(ana, team, { title: "Cartão" });
      const { columns } = await boards.board(owner, team);
      const before = await written();
      const cards: [unknown, string][] = [
        ["texto", INVALID],
        [[], INVALID],
        [{}, INVALID],
        [{ title: 7 }, INVALID],
        [{ title: " \n " }, "Write what is to be done."],
        [{ notes: 5, title: "A" }, INVALID],
        [{ dueAt: "2027-01-01", title: "A" }, INVALID],
        [{ dueAt: -1, title: "A" }, INVALID],
        [{ dueAt: 8.65e15, title: "A" }, INVALID],
        [{ personId: 7, title: "A" }, INVALID],
        [{ personId: "x\0y", title: "A" }, INVALID],
        [{ personId: out, title: "A" }, "Pick someone who sees this board."],
        [{ columnId: "nunca", title: "A" }, COLUMN_GONE],
        [{ columnId: {}, title: "A" }, INVALID],
        [{ id: "nunca", personId: null }, CARD_GONE],
        [{ id: "x".repeat(201) }, INVALID],
        [{ columnId: columns[1]?.id, id: card.id }, INVALID],
      ];
      for (const [asked, said] of cards) {
        const answer = await why(boards.saveCard(ana, { card: asked, team }));
        expect({ answer, asked }).toStrictEqual({ answer: said, asked });
      }
      const long = "x".repeat(TEAM_BOARD_LIMITS.comment + 1);
      const comments: [Record<string, unknown>, string][] = [
        [{}, INVALID],
        [{ text: null }, INVALID],
        [{ text: ["Oi"] }, INVALID],
        [{ text: " \n\u0000 " }, "Write the comment first."],
        [{ text: long }, "That comment is too long."],
        [{ card: "nunca", text: "Oi" }, CARD_GONE],
        [{ card: undefined, text: "Oi" }, CARD_GONE],
        [{ id: 7, text: "Oi" }, INVALID],
        [{ id: "nunca", text: "Oi" }, COMMENT_GONE],
      ];
      for (const [asked, said] of comments) {
        const answer = await why(
          boards.saveComment(ana, {
            card: card.id,
            team,
            text: undefined,
            ...asked,
          })
        );
        expect({ answer, asked }).toStrictEqual({ answer: said, asked });
      }
      for (const id of [undefined, "", 7, "nunca", "x\0y"]) {
        await expect(
          why(boards.removeComment(ana, { card: card.id, id, team }))
        ).resolves.toBe(COMMENT_GONE);
      }
      const move = { column: columns[1]?.id, id: card.id, team };
      await expect(
        why(boards.moveCard(ana, { ...move, before: card.id }))
      ).resolves.toBe(INVALID);
      await expect(
        why(boards.moveCard(ana, { ...move, column: null }))
      ).resolves.toBe(COLUMN_GONE);
      await expect(
        why(boards.moveCard(ana, { ...move, id: ["a"] }))
      ).resolves.toBe(CARD_GONE);
      const [todo] = columns;
      const lists: [unknown, string][] = [
        [[], "A board needs at least one column."],
        [null, "A board needs at least one column."],
        [["a"], INVALID],
        [[{ id: 5, name: "A" }], INVALID],
        [[todo, todo], INVALID],
        [[...columns, { id: "nunca" }], COLUMN_GONE],
        [[...columns, {}], INVALID],
        [[...columns, { name: " " }], "Give the column a name."],
        [
          [...columns, { name: "x".repeat(41) }],
          "That column name is too long.",
        ],
        [
          columns.slice(1),
          "Only an empty column can be removed. Move its cards first.",
        ],
        [
          Array.from({ length: 13 }, (_, n) => ({ name: `Coluna ${n}` })),
          "This board has too many columns.",
        ],
      ];
      for (const [asked, said] of lists) {
        const answer = await why(
          boards.setColumns(owner, { columns: asked, team, was: columns })
        );
        expect({ answer, asked }).toStrictEqual({ answer: said, asked });
      }
      await expect(written()).resolves.toBe(before);

      const extra = Array.from({ length: 9 }, () => ({
        name: "x".repeat(TEAM_BOARD_LIMITS.columnName),
      }));
      const { result: full } = await boards.setColumns(owner, {
        columns: [...columns, ...extra],
        team,
        was: columns,
      });
      expect(full).toHaveLength(TEAM_BOARD_LIMITS.columns);
      await outside.query(
        `INSERT INTO team_cards (id, team_id, column_id, title, position, created_at)
         SELECT 'bulk-' || n, $1, $2, 'Muitos', n, 1 FROM generate_series(1, $3::int) AS n`,
        [team, todo?.id, TEAM_BOARD_LIMITS.cards - 2]
      );
      const last = await Promise.all(
        [1, 2, 3].map(
          async (n) =>
            await why(
              boards.saveCard(ana, { card: { title: `Último ${n}` }, team })
            )
        )
      );
      expect(last.filter((said) => said === "done")).toHaveLength(1);
      expect(
        last.filter(
          (said) => said === "This board is full. Remove a card first."
        )
      ).toHaveLength(2);
      // A full column still moves.
      await boards.moveCard(ana, { column: todo?.id, id: card.id, team });
      const packed = await boards.board(ana, team);
      expect(packed.cards).toHaveLength(TEAM_BOARD_LIMITS.cards);
      expect(packed.cards.at(-1)?.id).toBe(card.id);

      const longest = await comment(ana, team, card.id, ` ${long.slice(1)} `);
      expect(longest.text).toHaveLength(TEAM_BOARD_LIMITS.comment);
      await outside.query(
        `INSERT INTO team_card_comments (id, card_id, person_id, text, created_at)
         SELECT 'said-' || n, $1, $2, 'Muitos', n FROM generate_series(1, $3::int) AS n`,
        [card.id, ana, TEAM_BOARD_LIMITS.comments - 2]
      );
      const talk = await Promise.all(
        ["Penúltimo", "Último", "Depois"].map(
          async (text) => await why(comment(ana, team, card.id, text))
        )
      );
      expect(talk.filter((said) => said === "done")).toHaveLength(1);
      expect(
        talk.filter(
          (said) =>
            said === "This card has too many comments. Delete one first."
        )
      ).toHaveLength(2);
      const talked = await boards.board(ana, team, card.id);
      expect(talked.cards.at(-1)?.comments).toBe(TEAM_BOARD_LIMITS.comments);
      expect(talked.open?.comments).toHaveLength(TEAM_BOARD_LIMITS.comments);
      // Full of comments, one of them can still be changed.
      await expect(
        why(
          boards.saveComment(ana, {
            card: card.id,
            id: longest.id,
            team,
            text: "Curto",
            was: longest.text,
          })
        )
      ).resolves.toBe("done");
    }, 60_000);

    it("gives the starting columns to the teams that were already here", async () => {
      const scratch = await scratchDatabase(alpha, outside);
      try {
        const all = loadMigrations();
        await migrate(
          scratch.pool,
          all.filter(({ version }) => version < 76)
        );
        await scratch.pool.query(
          "INSERT INTO teams (id, name, created_at, updated_at) VALUES ('t1', 'Vendas', 1, 1), ('t2', 'Suporte', 1, 1)"
        );
        await migrate(scratch.pool, all);
        const { rows } = await scratch.pool.query(
          "SELECT team_id, starting, name FROM team_columns ORDER BY team_id, position"
        );
        expect(rows).toStrictEqual(
          ["t1", "t2"].flatMap((team) =>
            ["todo", "doing", "done"].map((starting) => ({
              name: null,
              starting,
              team_id: team,
            }))
          )
        );
      } finally {
        await scratch.drop();
      }
    }, 60_000);

    it("tells a change to the pages that show the board, and to no other", async () => {
      const [ana, bia, out] = [
        await newcomer("Ana"),
        await newcomer("Bia"),
        await newcomer("Fora"),
      ];
      const team = await teamOf(ana, bia);
      const accounts = new PostgresPeople(pool);
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        installation: { name: "Pomar" },
        log: () => {
          // Nothing here is asked of the log.
        },
      });
      serveTeamBoards(pages, pool);
      await pages.start();
      const http = createServer((req, res) => {
        void (async () => {
          const key = /tucano=(?<key>[^;]+)/u.exec(req.headers.cookie ?? "")
            ?.groups?.key;
          const person = await accounts.authenticate(key);
          if (person === undefined) {
            res.writeHead(401).end();
            return;
          }
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          pages.handle(req, res, url, person);
        })();
      });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a listening TCP server has an address
      const { port } = http.address() as AddressInfo;
      const opened: Page[] = [];
      const enter = async (id: string): Promise<Page> => {
        const device = await accounts.deviceKey(id, "test");
        const page = await openPage(`http://127.0.0.1:${port}`, {
          cookie: `tucano=${device?.key}`,
        });
        opened.push(page);
        return page;
      };
      try {
        const [hers, his, theirs, boss] = [
          await enter(ana),
          await enter(bia),
          await enter(out),
          await enter(owner),
        ];
        const board = await hers.call<TeamBoard>("teamBoard", { team });
        const card = await hers.call<TeamCard>("saveTeamCard", {
          card: { title: "Pelo navegador" },
          team,
        });
        for (const page of [hers, his, boss]) {
          await waitFor(
            "the news of the board",
            () => heard(page).length === 1
          );
          expect(heard(page)).toStrictEqual([team]);
        }
        const move = { column: board.columns[1]?.id, id: card.id, team };
        const said = await his.call<TeamCardComment>("saveTeamCardComment", {
          card: card.id,
          team,
          text: "Combinado em segredo",
        });
        await waitFor("the news of a comment", () => heard(hers).length === 2);
        // It says that the board changed, and nothing of what was said.
        expect(JSON.stringify(hers.events())).not.toContain("segredo");
        await expect(
          hers.call("teamBoard", { card: card.id, team })
        ).resolves.toMatchObject({ open: { comments: [said] } });
        await his.call("removeTeamCardComment", {
          card: card.id,
          id: said.id,
          team,
        });
        await his.call("moveTeamCard", move);
        await boss.call("setTeamColumns", {
          columns: [...board.columns, { name: "Em revisão" }],
          team,
          was: board.columns,
        });
        await his.call("removeTeamCard", { id: card.id, team });
        await waitFor("the last change", () => heard(hers).length === 6);
        // Refused: no page hears a thing.
        await expect(his.call("moveTeamCard", move)).rejects.toMatchObject({
          code: "not-found",
          message: CARD_GONE,
        });
        await expect(theirs.call("teamBoard", { team })).rejects.toMatchObject({
          code: "not-allowed",
          message: UNAVAILABLE,
        });
        await expect(theirs.call("saveTeamCard", { team })).rejects.toThrow(
          "Invalid request (card)."
        );
        await expect(
          theirs.call("saveTeamCardComment", {
            card: card.id,
            team,
            text: "De fora",
          })
        ).rejects.toMatchObject({ code: "not-allowed", message: UNAVAILABLE });
        await expect(
          hers.call("saveTeamCardComment", { card: card.id, team, text: 7 })
        ).rejects.toThrow("Invalid request (text).");
        await expect(hers.call("teamBoards")).resolves.toMatchObject([
          { id: team },
        ]);
        await expect(theirs.call("teamBoards")).resolves.toStrictEqual([]);
        expect(heard(hers)).toHaveLength(6);
        expect(heard(theirs)).toStrictEqual([]);
      } finally {
        for (const page of opened) {
          page.close();
        }
        await pages.stop();
        http.closeAllConnections();
        http.close();
      }
    }, 60_000);
  }
);
