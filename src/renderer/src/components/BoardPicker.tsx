// Which board is on the screen: one's own (Board.tsx) or one of the teams' the
// person sees (TeamBoard.tsx). Nothing shows while there is no team's to go to.
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { call } from "../rpc";
import { onPostgres, serves } from "../served";
import { navigate, useStore } from "../store";

import "../team-board.css";

interface Named {
  id: string;
  name: string;
}

// The teams whose board I see, asked again when who is on a team may have
// changed. None until read, and none on the desktop's own core.
const useTeamBoards = (): Named[] => {
  const people = useStore((s) => s.people);
  const down = useStore((s) => s.coreDown);
  const [boards, setBoards] = useState<Named[]>([]);
  const asks = !down && onPostgres() && serves("teamBoards", "teamBoard");
  useEffect(() => {
    let live = asks;
    const read = async (): Promise<void> => {
      try {
        const found = await call("teamBoards");
        if (live) {
          setBoards(found);
        }
      } catch {
        // The last list stays; the next news of the people asks again.
      }
    };
    if (asks) {
      void read();
    }
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- who is on a team may have changed: the list is old
  }, [asks, people]);
  return boards;
};

// Picking a board changes the page, and this list with it: the keyboard goes on
// in the new one.
const picked = { now: false };
const goOn = (list: HTMLSelectElement | null): void => {
  if (list !== null && picked.now) {
    picked.now = false;
    if (document.activeElement === document.body) {
      list.focus();
    }
  }
};

export const BoardPicker = ({ team }: { team?: Named }): ReactNode => {
  const boards = useTeamBoards();
  const all =
    team === undefined || boards.some(({ id }) => id === team.id)
      ? boards
      : [...boards, team];
  return (
    all.length > 0 && (
      <select
        aria-label={L("ui.board.board")}
        className="tb-pick"
        onChange={(e) => {
          const { value } = e.target;
          picked.now = true;
          navigate(
            value === "" ? { kind: "board" } : { kind: "board", team: value }
          );
        }}
        ref={goOn}
        value={team?.id ?? ""}
      >
        <option value="">{L("ui.teamBoard.mine")}</option>
        {all.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    )
  );
};
