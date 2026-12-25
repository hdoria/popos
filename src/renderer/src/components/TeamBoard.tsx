// A team's board (docs/postgres-team-board.md): its columns, and the cards that
// say what is to be done, who is on it and by when. The server decides who sees
// it and what they may do; this page draws what it answered and asks again on
// every change (`team_board`) and whenever who is on the team may have changed
// (`people`). A change shows at once and the server has the last word: whatever
// it answers, the board is read again. The notes and the comments of a card come
// with the board only while that card is open.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { DragEvent, HTMLAttributes, ReactNode } from "react";

import { L, locale } from "../../../shared/lang";
import type {
  OpenTeamCard,
  TeamBoard,
  TeamBoardCard,
  TeamColumn,
} from "../../../shared/team-board";
import { TEAM_BOARD_LIMITS } from "../../../shared/team-board";
import { call } from "../rpc";
import { Refused } from "../rpc-errors";
import {
  getState,
  initials,
  navigate,
  personName,
  toast,
  useStore,
} from "../store";
import type { ChangeBoard, Saved } from "../team-board";
import {
  columnTitle,
  isLate,
  withChanges,
  withMoved,
  withoutCard,
} from "../team-board";
import { LoadFailed } from "./AccessOrigins";
import { BoardPicker } from "./BoardPicker";
import { confirmDialog } from "./Dialogs";
import { message } from "./Invite";
import { PersonAvatar } from "./PersonPicture";
import { TeamCardComments } from "./TeamCardComments";
import type { Unsent } from "./TeamCardComments";
import { TeamCardPanel } from "./TeamCardPanel";
import { TeamColumnsDialog } from "./TeamColumnsDialog";
import { Icon } from "./ui";

import "../team-board.css";

// `card`: the one that is open, if any.
const useTeamBoard = (
  id: string,
  card: string | null
): {
  board: TeamBoard | null;
  change: ChangeBoard;
  failed: boolean;
  read: () => Promise<void>;
} => {
  const rev = useStore((s) => s.teamBoardRevs[id] ?? 0);
  const people = useStore((s) => s.people);
  const down = useStore((s) => s.coreDown);
  const [board, setBoard] = useState<TeamBoard | null>(null);
  const [failed, setFailed] = useState(false);
  // The read that counts: an older one, or one from before a change of mine,
  // says nothing.
  const latest = useRef(0);
  const saving = useRef(0);
  const alive = useRef(false);
  // The board stopped being mine to see, and the page said so.
  const lost = useRef(false);
  const showing = useRef(card);
  useLayoutEffect(() => {
    showing.current = card;
  }, [card]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const read = useCallback(async (): Promise<void> => {
    latest.current += 1;
    const mine = latest.current;
    if (saving.current > 0 || !alive.current) {
      // While something is being saved, it is read once that has its answer.
      return;
    }
    try {
      const found = await call("teamBoard", {
        card: showing.current ?? undefined,
        team: id,
      });
      if (mine === latest.current) {
        setBoard(found);
        setFailed(false);
      }
    } catch (error) {
      if (mine !== latest.current || !alive.current) {
        return;
      }
      if (error instanceof Refused) {
        lost.current = true;
        toast(error.message);
        navigate({ kind: "board" });
        return;
      }
      setFailed(true);
    }
  }, [id]);

  useEffect(() => {
    const again = async (): Promise<void> => {
      await read();
    };
    if (!down) {
      void again();
    }
    return () => {
      latest.current += 1;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each one says the board is old
  }, [down, people, read, rev]);
  useEffect(() => {
    const open = async (): Promise<void> => {
      await read();
    };
    if (card !== null) {
      void open();
    }
  }, [card, read]);

  // Saved or refused, the board read after it is the server's.
  const change = useCallback(
    async <T,>(
      work: () => Promise<T>,
      meanwhile?: (board: TeamBoard) => TeamBoard
    ): Promise<Saved<T>> => {
      latest.current += 1;
      saving.current += 1;
      if (meanwhile !== undefined) {
        setBoard((now) => (now === null ? null : meanwhile(now)));
      }
      let saved: Saved<T>;
      try {
        saved = { ok: true, value: await work() };
      } catch (error) {
        saved = { ok: false, wrong: error };
      }
      saving.current -= 1;
      await read();
      return saved.ok ? saved : { ...saved, told: lost.current };
    },
    [read]
  );
  return { board, change, failed, read };
};

const say = (saved: Saved<unknown>): void => {
  if (!saved.ok && saved.told !== true && !getState().coreDown) {
    toast(message(saved.wrong));
  }
};

const useNames = (): ((id: string) => string) => {
  const me = useStore((s) => s.me);
  const people = useStore((s) => s.people);
  const former = useStore((s) => s.former);
  const you = useStore((s) => s.you);
  return (id) => personName({ former, me, people, you }, id);
};

interface Due {
  late: boolean;
  words: string;
}

const dueOf = (at: number | undefined, done: boolean): Due | undefined => {
  if (at === undefined) {
    return undefined;
  }
  const day = new Date(at).toLocaleDateString(locale(), {
    day: "numeric",
    month: "short",
  });
  const late = !done && isLate(at);
  return {
    late,
    words: late
      ? L("ui.teamBoard.lateSince", { day })
      : `${L("ui.board.by")} ${day}`,
  };
};

const CardFace = ({
  card,
  done,
  ghost,
  onDrag,
  onOpen,
  person,
  target,
}: {
  card: TeamBoardCard;
  done: boolean;
  ghost: boolean;
  onDrag: (id: string | null) => void;
  onOpen: (id: string) => void;
  person: string | undefined;
  target: boolean;
}): ReactNode => {
  const due = dueOf(card.dueAt, done);
  const comments =
    card.comments === undefined
      ? undefined
      : L("ui.teamBoard.commentCount", { comments: card.comments });
  return (
    <div
      aria-label={[card.title, person, due?.words, comments]
        .filter((part) => part !== undefined)
        .join(", ")}
      className={`bd-card ${ghost ? "ghost" : ""} ${target ? "tb-before" : ""}`}
      data-card={card.id}
      draggable
      onClick={() => {
        onOpen(card.id);
      }}
      onDragEnd={() => {
        onDrag(null);
      }}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", card.title);
        onDrag(card.id);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen(card.id);
        }
      }}
      role="button"
      tabIndex={0}
    >
      <div className="bd-c-title">{card.title}</div>
      {(due !== undefined ||
        person !== undefined ||
        comments !== undefined) && (
        <div className="bd-c-foot">
          {due !== undefined && (
            <span className={due.late ? "tb-late" : undefined}>
              {due.words}
            </span>
          )}
          {comments !== undefined && (
            <span className="tb-count" title={comments}>
              <Icon name="bubble" size={13} />
              {card.comments}
            </span>
          )}
          {person !== undefined && (
            <span className="tb-who">
              <PersonAvatar
                id={card.personId}
                initials={initials(person)}
                size={20}
              />
              <span>{person}</span>
            </span>
          )}
        </div>
      )}
    </div>
  );
};

// The card the pointer is above the middle of, so a drop goes before it.
const cardBelow = (
  e: DragEvent<HTMLElement>,
  dragging: string
): string | undefined => {
  for (const el of e.currentTarget.querySelectorAll<HTMLElement>(
    "[data-card]"
  )) {
    const { height, top } = el.getBoundingClientRect();
    if (el.dataset.card !== dragging && e.clientY < top + height / 2) {
      return el.dataset.card;
    }
  }
  return undefined;
};

interface Writing {
  add: () => Promise<void>;
  setTitle: (title: string) => void;
  title: string;
}

// The card being written. It is the board's, not its field's: the field moves
// when the columns do, and the words stay.
const useNewCard = (onAdd: (title: string) => Promise<boolean>): Writing => {
  const [title, setTitle] = useState("");
  // One at a time: a second Enter while it is on its way adds nothing.
  const sending = useRef(false);
  const add = async (): Promise<void> => {
    const words = title.trim();
    if (words === "" || sending.current) {
      return;
    }
    sending.current = true;
    if (await onAdd(words)) {
      // What was typed meanwhile is the next one.
      setTitle((now) => (now === title ? "" : now));
    }
    sending.current = false;
  };
  return { add, setTitle, title };
};

const NewCard = ({ add, setTitle, title }: Writing): ReactNode => (
  <form
    className="bd-add"
    onSubmit={(e) => {
      e.preventDefault();
      void add();
    }}
  >
    <span aria-hidden className="plus">
      +
    </span>
    <input
      aria-label={L("ui.board.newTask")}
      maxLength={TEAM_BOARD_LIMITS.title}
      onChange={(e) => {
        setTitle(e.target.value);
      }}
      placeholder={L("ui.board.newTask")}
      value={title}
    />
  </form>
);

interface Over {
  before?: string | undefined;
  column: string;
}

// What a column hears while a card is carried over it and when it is let go.
const dropProps = (
  column: string,
  dragging: string | null,
  over: Over | null,
  setOver: (over: Over | null) => void,
  onDrop: (over: Over) => void
): Pick<
  HTMLAttributes<HTMLElement>,
  "onDragLeave" | "onDragOver" | "onDrop"
> => {
  if (dragging === null) {
    return {};
  }
  const here = over?.column === column;
  return {
    onDragLeave: (e) => {
      const inside =
        e.relatedTarget instanceof Node &&
        e.currentTarget.contains(e.relatedTarget);
      if (here && !inside) {
        setOver(null);
      }
    },
    onDragOver: (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const before = cardBelow(e, dragging);
      if (!here || over.before !== before) {
        setOver({ before, column });
      }
    },
    onDrop: (e) => {
      e.preventDefault();
      onDrop({ before: cardBelow(e, dragging), column });
    },
  };
};

const Column = ({
  cards,
  column,
  dragging,
  names,
  onDrag,
  onDrop,
  onOpen,
  over,
  setOver,
  writing,
}: {
  cards: TeamBoardCard[];
  column: TeamColumn;
  dragging: string | null;
  names: (id: string) => string;
  onDrag: (id: string | null) => void;
  onDrop: (over: Over) => void;
  onOpen: (id: string) => void;
  over: Over | null;
  setOver: (over: Over | null) => void;
  // In the column where new cards go.
  writing: Writing | undefined;
}): ReactNode => {
  const title = columnTitle(column);
  const here = dragging !== null && over?.column === column.id;
  return (
    <section
      aria-label={title}
      className="tb-column"
      {...dropProps(column.id, dragging, over, setOver, onDrop)}
    >
      <div className="bd-ch">
        <h2>{title}</h2>
        <span className="n">{cards.length}</span>
      </div>
      <div className={`bd-col ${here ? "over" : ""}`}>
        {writing !== undefined && <NewCard {...writing} />}
        {cards.map((card) => (
          <CardFace
            card={card}
            done={column.starting === "done"}
            ghost={dragging === card.id}
            key={card.id}
            onDrag={onDrag}
            onOpen={onOpen}
            person={
              card.personId === undefined ? undefined : names(card.personId)
            }
            target={here && over.before === card.id}
          />
        ))}
        {cards.length === 0 && writing === undefined && (
          <div className="bd-empty">{L("ui.teamBoard.empty")}</div>
        )}
      </div>
    </section>
  );
};

const Columns = ({
  board,
  change,
  names,
  onOpen,
}: {
  board: TeamBoard;
  change: ChangeBoard;
  names: (id: string) => string;
  onOpen: (id: string) => void;
}): ReactNode => {
  const [carried, setCarried] = useState<TeamBoardCard | null>(null);
  const [over, setOver] = useState<Over | null>(null);
  const drag = (id: string | null): void => {
    setCarried(board.cards.find((c) => c.id === id) ?? null);
    setOver(null);
  };
  if (
    carried !== null &&
    !board.cards.some(
      (c) => c.id === carried.id && c.columnId === carried.columnId
    )
  ) {
    // Someone else moved it or took it away: what was being carried is gone
    // from the page, and it never says it was let go.
    drag(null);
  }
  const dragging = carried?.id ?? null;
  const add = async (title: string): Promise<boolean> => {
    const saved = await change(
      async () =>
        await call("saveTeamCard", { card: { title }, team: board.id })
    );
    say(saved);
    return saved.ok;
  };
  const writing = useNewCard(add);
  const drop = async (to: Over): Promise<void> => {
    const id = dragging;
    drag(null);
    const card = board.cards.find((c) => c.id === id);
    if (card === undefined) {
      return;
    }
    const there = board.cards.filter((c) => c.columnId === card.columnId);
    const next = there[there.indexOf(card) + 1]?.id;
    if (card.columnId === to.column && next === to.before) {
      // Where it was.
      return;
    }
    say(
      await change(
        async () => {
          await call("moveTeamCard", {
            before: to.before,
            column: to.column,
            id: card.id,
            team: board.id,
          });
        },
        (now) => withMoved(now, card.id, to.column, to.before)
      )
    );
  };
  return (
    <div className="tb-columns">
      {board.columns.map((column, i) => (
        <Column
          cards={board.cards.filter((c) => c.columnId === column.id)}
          column={column}
          dragging={dragging}
          key={column.id}
          names={names}
          onDrag={drag}
          onDrop={(to) => {
            void drop(to);
          }}
          onOpen={onOpen}
          over={over}
          setOver={setOver}
          writing={i === 0 ? writing : undefined}
        />
      ))}
    </div>
  );
};

// Until the board is read with it, the card shows only what the board has.
const openedOf = (
  board: TeamBoard | null,
  id: string | null
): OpenTeamCard | undefined =>
  board?.open?.id === id ? board?.open : undefined;

export const TeamBoardPage = ({ id }: { id: string }): ReactNode => {
  const [open, setOpen] = useState<string | null>(null);
  const { board, change, failed, read } = useTeamBoard(id, open);
  const names = useNames();
  const [editing, setEditing] = useState(false);
  const [unsent, setUnsent] = useState<Unsent>({});
  const page = useRef<HTMLDivElement>(null);
  const card = board?.cards.find((c) => c.id === open);
  const opened = openedOf(board, open);

  // Someone else took away the card that is open: there is nothing left to show.
  const gone = open !== null && board !== null && card === undefined;
  useEffect(() => {
    if (gone) {
      toast(L("shared.teamBoard.cardGone"));
    }
  }, [gone]);

  // Closing leaves the keyboard on the card it came from.
  const last = useRef<string | null>(null);
  useLayoutEffect(() => {
    const from = last.current;
    last.current = open;
    if (open === null && from !== null) {
      for (const el of page.current?.querySelectorAll<HTMLElement>(
        "[data-card]"
      ) ?? []) {
        if (el.dataset.card === from) {
          el.focus();
        }
      }
    }
  }, [open]);

  const remove = async (removed: TeamBoardCard): Promise<void> => {
    const sure = await confirmDialog({
      body: L("ui.teamBoard.deleteBody"),
      confirm: L("ui.board.delete"),
      danger: true,
      title: L("ui.teamBoard.deleteTitle", { title: removed.title }),
    });
    if (!sure) {
      return;
    }
    setOpen(null);
    say(
      await change(
        async () => {
          await call("removeTeamCard", { id: removed.id, team: id });
        },
        (now) => withoutCard(now, removed.id)
      )
    );
  };
  const move = async (moved: TeamBoardCard, column: string): Promise<void> => {
    say(
      await change(
        async () => {
          await call("moveTeamCard", { column, id: moved.id, team: id });
        },
        (now) => withMoved(now, moved.id, column)
      )
    );
  };

  const again = (
    <LoadFailed
      retry={() => {
        void read();
      }}
    />
  );
  return (
    <>
      <div className="bd flat" ref={page}>
        <div className="bd-top">
          <header className="bd-head">
            <div>
              <h1>{board?.name ?? L("ui.board.board")}</h1>
              {board !== null && (
                <div className="bd-date">
                  {L("ui.teamBoard.seenBy", { people: board.people.length })}
                </div>
              )}
            </div>
            <div className="bd-grow" />
            <div className="bd-tools">
              <BoardPicker team={{ id, name: board?.name ?? "…" }} />
              {board?.right === "columns" && (
                <button
                  className="bd-btn soft"
                  onClick={() => {
                    setEditing(true);
                  }}
                  type="button"
                >
                  {L("ui.teamBoard.columns")}
                </button>
              )}
            </div>
          </header>
          {failed && again}
        </div>
        <div className="bd-wrap">
          {board !== null && (
            <Columns
              board={board}
              change={change}
              names={names}
              onOpen={setOpen}
            />
          )}
        </div>
        {board !== null && card !== undefined && (
          <TeamCardPanel
            board={board}
            card={card}
            key={card.id}
            names={names}
            onClose={() => {
              setOpen(null);
            }}
            onMove={(column) => {
              void move(card, column);
            }}
            onRemove={() => {
              void remove(card);
            }}
            opened={opened}
            save={async (input, was) =>
              await change(
                async () =>
                  await call("saveTeamCard", {
                    card: { id: card.id, ...input },
                    team: id,
                    was,
                  }),
                (now) => withChanges(now, card.id, input)
              )
            }
            say={say}
          >
            {opened === undefined ? (
              failed && again
            ) : (
              <TeamCardComments
                board={board}
                change={change}
                names={names}
                opened={opened}
                say={say}
                setUnsent={setUnsent}
                unsent={unsent}
              />
            )}
          </TeamCardPanel>
        )}
      </div>
      {board !== null && editing && (
        <TeamColumnsDialog
          board={board}
          change={change}
          onClose={() => {
            setEditing(false);
          }}
        />
      )}
    </>
  );
};
