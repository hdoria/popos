// The board of each team, as a signed-in page calls it on PostgreSQL
// (src/core/postgres/team-board.ts). The store decides, from the id the sign-in
// found, whose board it is and what they may do there. Once a change commits,
// the pages of everyone who sees that board hear `team_board` and read it again;
// a refusal tells no page anything.
import type { Pool } from "pg";

import { Refusal } from "../core/postgres/refusal";
import type { TeamBoardChange } from "../core/postgres/team-board";
import { PostgresTeamBoards } from "../core/postgres/team-board";
import type { Params } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";

type BoardMethod =
  | "moveTeamCard"
  | "removeTeamCard"
  | "removeTeamCardComment"
  | "saveTeamCard"
  | "saveTeamCardComment"
  | "setTeamColumns"
  | "teamBoard";

const checked = <M extends BoardMethod>(
  method: M,
  params: unknown
): Params<M> => {
  const wrong = paramsError(method, params) ?? limitError(method, params);
  if (wrong !== undefined) {
    throw new Refusal(wrong);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- its shape was just checked
  return params as Params<M>;
};

export const serveTeamBoards = (
  pages: Pick<PostgresChatPages, "register" | "tell">,
  pool: Pool
): void => {
  const boards = new PostgresTeamBoards(pool);
  const told = <T>(team: string, change: TeamBoardChange<T>): T => {
    for (const reader of change.readers) {
      pages.tell({ id: team, type: "team_board" }, reader);
    }
    return change.result;
  };
  pages.register(
    "teamBoards",
    async ({ person }) => await boards.boards(person.id)
  );
  pages.register("teamBoard", async ({ params, person }) => {
    const { card, team } = checked("teamBoard", params);
    return await boards.board(person.id, team, card);
  });
  pages.register("saveTeamCard", async ({ now, params, person }) => {
    const p = checked("saveTeamCard", params);
    return told(p.team, await boards.saveCard(person.id, p, now));
  });
  pages.register("moveTeamCard", async ({ params, person }) => {
    const p = checked("moveTeamCard", params);
    told(p.team, await boards.moveCard(person.id, p));
  });
  pages.register("removeTeamCard", async ({ params, person }) => {
    const p = checked("removeTeamCard", params);
    told(p.team, await boards.removeCard(person.id, p));
  });
  pages.register("saveTeamCardComment", async ({ now, params, person }) => {
    const p = checked("saveTeamCardComment", params);
    return told(p.team, await boards.saveComment(person.id, p, now));
  });
  pages.register("removeTeamCardComment", async ({ params, person }) => {
    const p = checked("removeTeamCardComment", params);
    told(p.team, await boards.removeComment(person.id, p));
  });
  pages.register("setTeamColumns", async ({ params, person }) => {
    const p = checked("setTeamColumns", params);
    return told(p.team, await boards.setColumns(person.id, p));
  });
};
