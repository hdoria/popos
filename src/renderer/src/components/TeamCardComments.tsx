// What people say on a card of a team's board, at the foot of the open card:
// from the first to the last, and a field for the next. The server decides who
// reads and writes here; each one changes only their own words, and whoever
// manages the team may also delete someone else's.
import { useRef, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";

import { L } from "../../../shared/lang";
import type {
  OpenTeamCard,
  TeamBoard,
  TeamCardComment,
} from "../../../shared/team-board";
import { TEAM_BOARD_LIMITS } from "../../../shared/team-board";
import { call } from "../rpc";
import { initials, useStore } from "../store";
import type { ChangeBoard, Saved } from "../team-board";
import { confirmDialog } from "./Dialogs";
import { PersonAvatar } from "./PersonPicture";
import { time } from "./ui";

// Words not sent yet: a new comment by the id of its card, and one being
// changed by its own, with the text it had (`was`). The page of the board keeps
// them, so closing the card loses none.
export type Unsent = Readonly<Record<string, { text: string; was?: string }>>;

const without = (unsent: Unsent, key: string): Unsent =>
  Object.fromEntries(Object.entries(unsent).filter(([k]) => k !== key));

const Field = ({
  busy,
  children,
  label,
  onSend,
  onWrite,
  text,
}: {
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
          <span>{L("ui.messageMenu.edited")}</span>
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
  const [busy, setBusy] = useState(false);

  const write = (key: string, text: string, was?: string): void => {
    setUnsent((now) => ({ ...now, [key]: { text, was } }));
  };
  const drop = (key: string): void => {
    setUnsent((now) => without(now, key));
  };
  // The new one when there is no `id`.
  const send = async (id?: string): Promise<void> => {
    const key = id ?? opened.id;
    const words = unsent[key];
    if (words === undefined || words.text.trim() === "" || sending.current) {
      return;
    }
    sending.current = true;
    setBusy(true);
    const saved = await change(
      async () =>
        await call("saveTeamCardComment", {
          card: opened.id,
          id,
          team: board.id,
          text: words.text,
          was: words.was,
        })
    );
    sending.current = false;
    setBusy(false);
    say(saved);
    if (saved.ok) {
      drop(key);
      if (id !== undefined) {
        // Its field goes, and the keyboard stays here.
        section.current?.focus();
      }
    }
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
    section.current?.focus();
  };

  const wordsOf = (comment: TeamCardComment): ReactNode => {
    const words = unsent[comment.id];
    const mine = comment.personId !== undefined && comment.personId === you;
    if (words !== undefined && mine) {
      return (
        <Field
          busy={busy}
          label={L("ui.teamBoard.changeComment")}
          onSend={() => {
            void send(comment.id);
          }}
          onWrite={(text) => {
            write(comment.id, text, words.was);
          }}
          text={words.text}
        >
          <button className="bd-btn ink sm" type="submit">
            {L("ui.pages.save")}
          </button>
          <button
            className="bd-btn quiet sm"
            onClick={() => {
              drop(comment.id);
              section.current?.focus();
            }}
            type="button"
          >
            {L("ui.board.cancel")}
          </button>
        </Field>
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
                  write(comment.id, comment.text, comment.text);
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

  return (
    <section
      aria-label={L("ui.teamBoard.comments")}
      className="tb-talk"
      ref={section}
      tabIndex={-1}
    >
      <h3>{L("ui.teamBoard.comments")}</h3>
      {opened.comments.length > 0 && (
        <ol>
          {opened.comments.map((comment) => (
            <Said
              comment={comment}
              key={comment.id}
              name={
                comment.personId === undefined
                  ? L("ui.store.someone")
                  : names(comment.personId)
              }
            >
              {wordsOf(comment)}
            </Said>
          ))}
        </ol>
      )}
      <Field
        busy={busy}
        label={L("ui.teamBoard.newComment")}
        onSend={() => {
          void send();
        }}
        onWrite={(text) => {
          write(opened.id, text);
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
