// The columns of a team's board, for whoever manages the team: their names and
// their order, a new one, or one less. They are saved together and refused if
// someone changed them since this window opened. A column with cards stays.
import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import type { TeamBoard } from "../../../shared/team-board";
import { TEAM_BOARD_LIMITS } from "../../../shared/team-board";
import { call } from "../rpc";
import type { ChangeBoard } from "../team-board";
import { columnTitle } from "../team-board";
import { message } from "./Invite";
import { Modal } from "./Modal";
import { Icon } from "./ui";

interface Row {
  id?: string;
  key: string;
  name: string;
  // As it was when the window opened: left like that, it is not renamed.
  was?: string;
}

export const TeamColumnsDialog = ({
  board,
  change,
  onClose,
}: {
  board: TeamBoard;
  change: ChangeBoard;
  onClose: () => void;
}): ReactNode => {
  // The columns as they were read when the window opened.
  const was = useRef(board.columns);
  const [rows, setRows] = useState<Row[]>(() =>
    board.columns.map((column) => ({
      id: column.id,
      key: column.id,
      name: columnTitle(column),
      was: columnTitle(column),
    }))
  );
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState("");
  const added = useRef(0);
  const list = useRef<HTMLOListElement>(null);

  const save = async (): Promise<void> => {
    setBusy(true);
    const saved = await change(
      async () =>
        await call("setTeamColumns", {
          columns: rows.map(({ id, name, was: before }) => ({
            id,
            name: name === before ? undefined : name,
          })),
          team: board.id,
          was: was.current,
        })
    );
    setBusy(false);
    if (saved.ok) {
      onClose();
    } else {
      setWrong(message(saved.wrong));
    }
  };
  const shift = (from: number, by: -1 | 1): void => {
    setRows((now) => {
      const next = [...now];
      next.splice(from + by, 0, ...next.splice(from, 1));
      return next;
    });
  };

  return (
    <Modal onClose={onClose} title={L("ui.teamBoard.columnsTitle")}>
      <form
        className="tb-edit"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <ol ref={list}>
          {rows.map((row, i) => {
            const used = board.cards.some((card) => card.columnId === row.id);
            return (
              <li key={row.key}>
                <input
                  aria-label={L("ui.teamBoard.columnName")}
                  maxLength={TEAM_BOARD_LIMITS.columnName}
                  onChange={(e) => {
                    const name = e.target.value;
                    setRows((now) =>
                      now.map((r) => (r.key === row.key ? { ...r, name } : r))
                    );
                  }}
                  required
                  value={row.name}
                />
                <button
                  aria-label={L("ui.teamBoard.moveUp", { name: row.name })}
                  className="icon-btn"
                  disabled={i === 0}
                  onClick={() => {
                    shift(i, -1);
                  }}
                  type="button"
                >
                  <Icon name="up" size={15} />
                </button>
                <button
                  aria-label={L("ui.teamBoard.moveDown", { name: row.name })}
                  className="icon-btn"
                  disabled={i === rows.length - 1}
                  onClick={() => {
                    shift(i, 1);
                  }}
                  type="button"
                >
                  <Icon name="down" size={15} />
                </button>
                <button
                  aria-label={L("ui.teamBoard.removeColumn", {
                    name: row.name,
                  })}
                  className="icon-btn"
                  disabled={used || rows.length === 1}
                  onClick={() => {
                    setRows((now) => now.filter((r) => r.key !== row.key));
                  }}
                  title={
                    used ? L("shared.teamBoard.columnHasCards") : undefined
                  }
                  type="button"
                >
                  <Icon name="trash" size={15} />
                </button>
              </li>
            );
          })}
        </ol>
        <button
          className="btn btn--ghost btn--sm"
          disabled={rows.length >= TEAM_BOARD_LIMITS.columns}
          onClick={() => {
            added.current += 1;
            const key = `new-${added.current}`;
            setRows((now) => [...now, { key, name: "" }]);
            // Once the new field is there.
            requestAnimationFrame(() => {
              list.current
                ?.querySelector<HTMLInputElement>("li:last-child input")
                ?.focus();
            });
          }}
          type="button"
        >
          {L("ui.teamBoard.addColumn")}
        </button>
        {wrong !== "" && (
          <p className="note note--error" role="alert">
            {wrong}
          </p>
        )}
        <footer className="modal__foot">
          <span className="grow" />
          <button
            className="btn btn--ghost btn--sm"
            onClick={onClose}
            type="button"
          >
            {L("ui.dialogs.cancel")}
          </button>
          <button className="btn btn--sm" disabled={busy} type="submit">
            {L("ui.dialogs.save")}
          </button>
        </footer>
      </form>
    </Modal>
  );
};
