// What people say on a card of a team's board, at the foot of the open card:
// from the first to the last, and a field for the next. The server decides who
// reads and writes here; each one changes only their own words, and whoever
// manages the team may also delete someone else's.
import { useRef } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";

import { L } from "../../../shared/lang";
import type {
  OpenTeamCard,
  TeamBoard,
  TeamCardComment,
} from "../../../shared/team-board";
import { TEAM_BOARD_LIMITS } from "../../../shared/team-board";
import { call } from "../rpc";
import { Refused } from "../rpc-errors";
import { initials, useStore } from "../store";
import type { ChangeBoard, Saved } from "../team-board";
import { confirmDialog } from "./Dialogs";
import { PersonAvatar } from "./PersonPicture";
import { time } from "./ui";

// Words not saved yet: a new comment by the id of its card, and one being
// changed by its own, with the text it had (`was`), or without it once that
// changed meanwhile and the new one is shown above. `of`: the comment being
// changed and its card, so its words stay in sight if it is deleted meanwhile.
// `sent`: on their way. The page of the board keeps them, so closing the card
// loses none and sends none twice.
export type Unsent = Readonly<
  Record<
    string,
    {
      of?: { card: string; comment: TeamCardComment };
      sent?: boolean;
      text: string;
      was?: string;
    }
  >
>;

const without = (unsent: Unsent, key: string): Unsent =>
  Object.fromEntries(Object.entries(unsent).filter(([k]) => k !== key));

// The comments of a card, and in their places the deleted ones whose words were
// still being changed here.
const withDeleted = (
  { comments, id }: OpenTeamCard,
  unsent: Unsent
): { comment: TeamCardComment; deleted: boolean }[] => {
  const there = new Set(comments.map((c) => c.id));
  const deleted = Object.values(unsent).flatMap(({ of }) =>
    of?.card === id && !there.has(of.comment.id) ? [of.comment] : []
  );
  return [
    ...comments.map((comment) => ({ comment, deleted: false })),
    ...deleted.map((comment) => ({ comment, deleted: true })),
  ].toSorted((a, b) => a.comment.createdAt - b.comment.createdAt);
};

const Field = ({
  autoFocus,
  busy,
  children,
  label,
  onSend,
  onWrite,
  text,
}: {
  autoFocus?: boolean;
  busy: boolean;
  // The buttons, beside the field's own way to send (Ctrl or ⌘ and Enter).
  children: ReactNode;
  label: string;
  onSend: () => void;
  onWrite: (text: string) => void;
  text: string;
}): ReactNode => (
  <form
    className="bd-form tb-say"
    onSubmit={(e) => {
      e.preventDefault();
      onSend();
    }}
  >
    <textarea
      aria-label={label}
      autoFocus={autoFocus}
      maxLength={TEAM_BOARD_LIMITS.comment}
      onChange={(e) => {
        onWrite(e.target.value);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          onSend();
        }
      }}
      placeholder={label}
      readOnly={busy}
      value={text}
    />
    <div className="bd-acts">{children}</div>
  </form>
);

const Said = ({
  children,
  comment,
  name,
}: {
  // Its words, or the field that changes them.
  children: ReactNode;
  comment: TeamCardComment;
  name: string;
}): ReactNode => (
  <li data-comment={comment.id}>
    <PersonAvatar id={comment.personId} initials={initials(name)} size={24} />
    <div>
      <div className="tb-said-by">
        <b>{name}</b>
        <time dateTime={new Date(comment.createdAt).toISOString()}>
          {time(comment.createdAt)}
        </time>
        {comment.editedAt !== undefined && (
          <span>{L("ui.teamBoard.edited")}</span>
        )}
      </div>
      {children}
    </div>
  </li>
);

export const TeamCardComments = ({
  board,
  change,
  names,
  opened,
  say,
  setUnsent,
  unsent,
}: {
  board: TeamBoard;
  change: ChangeBoard;
  names: (id: string) => string;
  opened: OpenTeamCard;
  // Tells what went wrong, if anything did.
  say: (saved: Saved<unknown>) => void;
  setUnsent: Dispatch<SetStateAction<Unsent>>;
  unsent: Unsent;
}): ReactNode => {
  const you = useStore((s) => s.you);
  const section = useRef<HTMLElement>(null);
  // One at a time: a second press while it is on its way sends nothing.
  const sending = useRef(false);
  const busy = Object.values(unsent).some(({ sent }) => sent === true);

  const write = (key: string, words: Unsent[string]): void => {
    setUnsent((now) => ({ ...now, [key]: words }));
  };
  const drop = (key: string): void => {
    setUnsent((now) => without(now, key));
  };
  // The button or the field that was used goes away, and the keyboard stays
  // here, unless it is already somewhere else.
  const stay = (): void => {
    const at = document.activeElement;
    if (
      at === null ||
      at === document.body ||
      at.closest("[data-comment]") !== null
    ) {
      section.current?.focus();
    }
  };
  // The words under `key`: a new comment when no `comment` is being changed.
  const send = async (
    key: string,
    comment?: TeamCardComment
  ): Promise<void> => {
    const words = unsent[key];
    if (words === undefined || words.text.trim() === "") {
      return;
    }
    if (busy || sending.current) {
      return;
    }
    sending.current = true;
    const { of, text } = words;
    const was = comment && (words.was ?? comment.text);
    write(key, { of, sent: true, text, was });
    const saved = await change(
      async () =>
        await call("saveTeamCardComment", {
          card: opened.id,
          id: comment?.id,
          team: board.id,
          text,
          was,
        })
    );
    sending.current = false;
    say(saved);
    if (saved.ok) {
      drop(key);
      if (key !== opened.id) {
        stay();
      }
      return;
    }
    const { wrong } = saved;
    const changed = wrong instanceof Refused && wrong.code === "changed";
    write(key, { of, text, was: changed ? undefined : was });
  };
  const remove = async (id: string): Promise<void> => {
    const sure = await confirmDialog({
      body: L("ui.teamBoard.deleteCommentBody"),
      confirm: L("ui.board.delete"),
      danger: true,
      title: L("ui.teamBoard.deleteCommentTitle"),
    });
    if (!sure) {
      return;
    }
    say(
      await change(async () => {
        await call("removeTeamCardComment", {
          card: opened.id,
          id,
          team: board.id,
        });
      })
    );
    stay();
  };

  const wordsOf = (comment: TeamCardComment, deleted: boolean): ReactNode => {
    const words = unsent[comment.id];
    const mine = comment.personId !== undefined && comment.personId === you;
    if (words !== undefined && mine) {
      return (
        <>
          {deleted ? (
            <p role="alert">{L("ui.teamBoard.commentDeleted")}</p>
          ) : (
            words.was === undefined && <p>{comment.text}</p>
          )}
          <Field
            autoFocus
            busy={busy}
            label={L(
              deleted ? "ui.teamBoard.newComment" : "ui.teamBoard.changeComment"
            )}
            onSend={() => {
              void send(comment.id, deleted ? undefined : comment);
            }}
            onWrite={(text) => {
              write(comment.id, { of: words.of, text, was: words.was });
            }}
            text={words.text}
          >
            <button className="bd-btn ink sm" type="submit">
              {L(deleted ? "ui.teamBoard.comment" : "ui.pages.save")}
            </button>
            <button
              className="bd-btn quiet sm"
              onClick={() => {
                drop(comment.id);
                stay();
              }}
              type="button"
            >
              {L("ui.board.cancel")}
            </button>
          </Field>
        </>
      );
    }
    return (
      <>
        <p>{comment.text}</p>
        {(mine || board.right === "columns") && (
          <div className="tb-said-acts">
            {mine && (
              <button
                className="text-btn"
                onClick={() => {
                  const { text } = comment;
                  const of = { card: opened.id, comment };
                  write(comment.id, { of, text, was: text });
                }}
                type="button"
              >
                {L("ui.teamBoard.edit")}
              </button>
            )}
            <button
              className="text-btn"
              onClick={() => {
                void remove(comment.id);
              }}
              type="button"
            >
              {L("ui.board.delete")}
            </button>
          </div>
        )}
      </>
    );
  };

  const said = withDeleted(opened, unsent);
  return (
    <section
      aria-label={L("ui.teamBoard.comments")}
      className="tb-talk"
      ref={section}
      tabIndex={-1}
    >
      <h3>{L("ui.teamBoard.comments")}</h3>
      {said.length > 0 && (
        <ol>
          {said.map(({ comment, deleted }) => (
            <Said
              comment={comment}
              key={comment.id}
              name={
                comment.personId === undefined
                  ? L("ui.store.someone")
                  : names(comment.personId)
              }
            >
              {wordsOf(comment, deleted)}
            </Said>
          ))}
        </ol>
      )}
      <Field
        busy={busy}
        label={L("ui.teamBoard.newComment")}
        onSend={() => {
          void send(opened.id);
        }}
        onWrite={(text) => {
          write(opened.id, { text });
        }}
        text={unsent[opened.id]?.text ?? ""}
      >
        <button className="bd-btn soft sm" type="submit">
          {L("ui.teamBoard.comment")}
        </button>
      </Field>
    </section>
  );
};
