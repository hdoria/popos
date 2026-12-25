// A card of a team's board, open at the side: its words, its column, who is on
// it and by when. The words are saved when the field is left or the card is
// closed, together with the ones they replace: if someone changed those
// meanwhile, what was typed stays here until its writer picks which to keep.
// The notes come a moment after the rest (`opened`), and until then the words
// are only read: what replaces them has to know them.
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import type {
  OpenTeamCard,
  TeamBoard,
  TeamBoardCard,
  TeamCard,
} from "../../../shared/team-board";
import { TEAM_BOARD_LIMITS } from "../../../shared/team-board";
import { Refused } from "../rpc-errors";
import type { CardChanges, Saved } from "../team-board";
import { columnTitle, dayOf, middayOf } from "../team-board";

interface Words {
  notes: string;
  title: string;
}

const wordsOf = (card: { notes?: string; title: string }): Words => ({
  notes: card.notes ?? "",
  title: card.title,
});

export const TeamCardPanel = ({
  board,
  card,
  children,
  names,
  onClose,
  onMove,
  onRemove,
  opened,
  save,
  say,
}: {
  board: TeamBoard;
  card: TeamBoardCard;
  // What goes under the card's own fields.
  children: ReactNode;
  names: (id: string) => string;
  onClose: () => void;
  onMove: (column: string) => void;
  onRemove: () => void;
  opened: OpenTeamCard | undefined;
  save: (changes: CardChanges, was?: Words) => Promise<Saved<TeamCard>>;
  // Tells what went wrong, if anything did.
  say: (saved: Saved<TeamCard>) => void;
}): ReactNode => {
  const saved = wordsOf({ notes: opened?.notes, title: card.title });
  // What is being written, null while the card shows what is saved.
  const [draft, setDraft] = useState<Words | null>(null);
  // The words the draft replaces: those there when the writing began, or the
  // last ones of mine that were saved.
  const was = useRef<Words>(saved);
  // Someone else changed them since.
  const [clash, setClash] = useState(false);
  const sending = useRef<{ draft: Words; done: Promise<boolean> } | null>(null);
  const panel = useRef<HTMLElement>(null);
  const question = useRef<HTMLDivElement>(null);
  // The day while it is typed: a year comes one figure at a time.
  const [day, setDay] = useState<string | null>(null);

  const shown = draft ?? saved;
  const write = (words: Partial<Words>): void => {
    if (draft === null) {
      was.current = saved;
    }
    setDraft({ ...shown, ...words });
  };

  const send = async (words: Words): Promise<boolean> => {
    const replaced = was.current;
    const title = words.title.trim();
    const changes: CardChanges = {
      ...(title === "" || title === replaced.title ? {} : { title }),
      ...(words.notes === replaced.notes ? {} : { notes: words.notes }),
    };
    if (Object.keys(changes).length > 0) {
      const answer = await save(changes, replaced);
      if (!answer.ok) {
        const { wrong } = answer;
        const changed = wrong instanceof Refused && wrong.code === "changed";
        setClash(changed);
        if (!changed) {
          say(answer);
        }
        return false;
      }
      was.current = wordsOf(answer.value);
    }
    setClash(false);
    // What was typed while it was on its way stays, to be saved next.
    setDraft((now) => (now === words ? null : now));
    return true;
  };
  // Leaving a field and closing right after save the same words once. Others
  // typed meanwhile wait their turn: what they replace is what was being saved.
  const keep = async (words: Words | null): Promise<boolean> => {
    if (words === null) {
      return true;
    }
    const before = sending.current;
    if (before !== null) {
      const done = await before.done;
      return done && before.draft !== words ? await keep(words) : done;
    }
    const mine = { done: send(words), draft: words };
    sending.current = mine;
    const done = await mine.done;
    if (sending.current === mine) {
      sending.current = null;
    }
    return done;
  };
  const leaveField = (): void => {
    if (!clash) {
      void keep(draft);
    }
  };
  const close = async (): Promise<void> => {
    if (clash) {
      // Which words stay is asked first.
      question.current?.focus();
    } else if (await keep(draft)) {
      onClose();
    }
  };
  const pressed = useEffectEvent((e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.stopPropagation();
      void close();
    }
  });
  useEffect(() => {
    const at = panel.current;
    const press = (e: KeyboardEvent): void => {
      pressed(e);
    };
    at?.focus();
    at?.addEventListener("keydown", press);
    return () => {
      at?.removeEventListener("keydown", press);
    };
  }, []);
  // Over what the card says now; what I had not touched stays as they left it.
  const keepMine = (): void => {
    const { notes, title } = was.current;
    const mine = {
      notes: shown.notes === notes ? saved.notes : shown.notes,
      title: shown.title === title ? saved.title : shown.title,
    };
    setDraft(mine);
    was.current = saved;
    void keep(mine);
    // The question goes, and the keyboard stays on the card.
    panel.current?.focus();
  };
  const set = async (changes: CardChanges): Promise<void> => {
    say(await save(changes));
  };

  const setDue = (value: string): void => {
    const whole = value === "" || value >= "1970";
    setDay(whole ? null : value);
    if (whole) {
      void set({ dueAt: middayOf(value) });
    }
  };

  const people = board.people
    .map((id) => ({ id, name: names(id) }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      <div
        className="bd-scrim"
        onPointerDown={() => {
          void close();
        }}
      />
      <aside
        aria-label={card.title}
        className="bd-side"
        ref={panel}
        role="dialog"
        tabIndex={-1}
      >
        <div className="bd-side-body">
          <div className="bd-side-top">
            <span className="bd-pill todo">{board.name}</span>
            <span className="bd-grow" />
            <button
              aria-label={L("ui.board.close")}
              className="bd-icon-btn"
              onClick={() => {
                void close();
              }}
              type="button"
            >
              ✕
            </button>
          </div>
          {clash && (
            <div
              className="bd-box bad tb-clash"
              ref={question}
              role="alert"
              tabIndex={-1}
            >
              <p>{L("ui.teamBoard.clash")}</p>
              <blockquote>
                <b>{saved.title}</b>
                {saved.notes !== "" && <span>{saved.notes}</span>}
              </blockquote>
              <div className="bd-acts">
                <button
                  className="bd-btn soft sm"
                  onClick={() => {
                    setDraft(null);
                    setClash(false);
                    panel.current?.focus();
                  }}
                  type="button"
                >
                  {L("ui.teamBoard.keepTheirs")}
                </button>
                <button
                  className="bd-btn ink sm"
                  onClick={keepMine}
                  type="button"
                >
                  {L("ui.teamBoard.keepMine")}
                </button>
              </div>
            </div>
          )}
          <div className="bd-form">
            <input
              aria-label={L("ui.board.title")}
              className="title-in"
              maxLength={TEAM_BOARD_LIMITS.title}
              onBlur={leaveField}
              onChange={(e) => {
                write({ title: e.target.value });
              }}
              readOnly={opened === undefined}
              value={shown.title}
            />
            <label>
              {L("ui.teamBoard.details")}
              <textarea
                maxLength={TEAM_BOARD_LIMITS.notes}
                onBlur={leaveField}
                onChange={(e) => {
                  write({ notes: e.target.value });
                }}
                readOnly={opened === undefined}
                value={shown.notes}
              />
            </label>
            <label>
              {L("ui.teamBoard.column")}
              <select
                onChange={(e) => {
                  onMove(e.target.value);
                }}
                value={card.columnId}
              >
                {board.columns.map((column) => (
                  <option key={column.id} value={column.id}>
                    {columnTitle(column)}
                  </option>
                ))}
              </select>
            </label>
            <div className="bd-row2">
              <label>
                {L("ui.teamBoard.who")}
                <select
                  onChange={(e) => {
                    const { value } = e.target;
                    void set({ personId: value === "" ? null : value });
                  }}
                  value={card.personId ?? ""}
                >
                  <option value="">{L("ui.teamBoard.nobody")}</option>
                  {people.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {L("ui.board.due")}
                <input
                  onChange={(e) => {
                    setDue(e.target.value);
                  }}
                  max="9999-12-31"
                  type="date"
                  value={day ?? dayOf(card.dueAt)}
                />
              </label>
            </div>
          </div>
          {children}
        </div>
        <div className="bd-side-foot">
          <span className="cost">
            {card.createdBy !== undefined &&
              L("ui.teamBoard.createdBy", { name: names(card.createdBy) })}
          </span>
          <button
            className="bd-btn quiet danger"
            onClick={onRemove}
            type="button"
          >
            {L("ui.board.delete")}
          </button>
        </div>
      </aside>
    </>
  );
};
