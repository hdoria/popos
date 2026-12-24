// A person's own message after it was sent (docs/postgres-message-edits.md):
// changing and deleting it, and what everyone reads of a message that was
// changed or deleted. PostgreSQL only.
import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, SubmitEvent } from "react";
import { createPortal } from "react-dom";

import { L, locale } from "../../../shared/lang";
import type { Message } from "../../../shared/types";
import { deleteMessage, editMessage, editOf, keepEdit } from "../own-messages";
import { onPostgres, serves } from "../served";
import { isMine, useStore } from "../store";
import type { State } from "../store";
import { Modal } from "./Modal";
import { Icon } from "./ui";

const conversationOf = (s: State, message: Message) =>
  s.conversations.find((c) => c.id === message.conversationId);

// Whether this message is the reader's to change here.
export const changeable = (s: State, message: Message): boolean =>
  onPostgres() &&
  serves("deleteMessage") &&
  message.deletedAt === undefined &&
  message.author.kind === "person" &&
  isMine(s, message.author);

// Deleting goes for everyone and can't be undone. In a private conversation it
// takes the summary written since too (forgetPrivateSummary, message-edits.ts).
function AskToDelete({
  message,
  onClose,
}: {
  message: Message;
  onClose: () => void;
}): ReactNode {
  const [deleting, setDeleting] = useState(false);
  const summaryToo = useStore((s) => {
    const conversation = conversationOf(s, message);
    return (
      conversation?.kind === "dm" &&
      message.threadId === undefined &&
      (conversation.summary ?? "") !== "" &&
      (conversation.summaryAt ?? 0) >= message.at
    );
  });
  const remove = async (): Promise<void> => {
    setDeleting(true);
    // Once it's gone, so is this: the message has nothing to change any more.
    await deleteMessage(message.id);
    onClose();
  };
  return (
    <Modal title={L("ui.ownMessage.deleteTitle")} onClose={onClose}>
      <p className="small modal__lead">{L("ui.ownMessage.deleteBody")}</p>
      {summaryToo && (
        <p className="small modal__lead">
          {L("ui.ownMessage.deleteSummaryToo")}
        </p>
      )}
      <footer className="modal__foot">
        <span className="grow" />
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={onClose}
        >
          {L("ui.conversation.cancel")}
        </button>
        <button
          type="button"
          className="btn btn--danger btn--sm"
          disabled={deleting}
          onClick={() => {
            void remove();
          }}
        >
          {L("ui.ownMessage.deleteConfirm")}
        </button>
      </footer>
    </Modal>
  );
}

// Changing and deleting a message of mine, under it. Nothing new is written in a
// channel set aside: there, only deleting.
export function OwnMessageTools({
  message,
  onEdit,
}: {
  message: Message;
  onEdit: () => void;
}): ReactNode {
  const [asking, setAsking] = useState(false);
  const setAside = useStore(
    (s) => conversationOf(s, message)?.archived === true
  );
  return (
    <>
      {!setAside && (
        <button
          type="button"
          className="msg__copy"
          title={L("ui.ownMessage.edit")}
          aria-label={L("ui.ownMessage.edit")}
          onClick={onEdit}
        >
          <Icon name="edit" size={15} />
        </button>
      )}
      <button
        type="button"
        className="msg__copy"
        title={L("ui.ownMessage.delete")}
        aria-label={L("ui.ownMessage.delete")}
        aria-haspopup="dialog"
        onClick={() => {
          setAsking(true);
        }}
      >
        <Icon name="trash" size={15} />
      </button>
      {/* Over the page: the message is a layer of its own. */}
      {asking &&
        createPortal(
          <AskToDelete
            message={message}
            onClose={() => {
              setAsking(false);
            }}
          />,
          document.body
        )}
    </>
  );
}

// The message's words, open to change where they are. Enter saves, Shift+Enter
// goes to a new line and Esc leaves them as they were.
function EditOwnMessage({
  hasFiles,
  message,
  onDone,
}: {
  hasFiles: boolean;
  message: Message;
  onDone: () => void;
}): ReactNode {
  const [text, setText] = useState(() => editOf(message.id) ?? message.text);
  const [saving, setSaving] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const hint = useId();
  const typed = text.trim();
  const ready = !saving && (typed !== "" || hasFiles);
  useEffect(() => {
    // Back with its row, it takes nobody from what they went on to.
    if (editOf(message.id) !== undefined) {
      return;
    }
    keepEdit(message.id, message.text);
    const { current } = field;
    current?.focus();
    current?.setSelectionRange?.(current.value.length, current.value.length);
  }, [message.id, message.text]);
  const save = async (): Promise<void> => {
    if (!ready) {
      return;
    }
    if (typed === message.text.trim()) {
      onDone();
      return;
    }
    setSaving(true);
    // What was typed stays when it could not be saved.
    if (await editMessage(message.id, typed)) {
      onDone();
    } else {
      setSaving(false);
    }
  };
  const submit = (e: SubmitEvent): void => {
    e.preventDefault();
    void save();
  };
  const press = (e: KeyboardEvent): void => {
    if (e.nativeEvent.isComposing) {
      return;
    }
    if (e.key === "Escape") {
      e.stopPropagation();
      onDone();
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void save();
    }
  };
  return (
    <form className="msg__edit" onSubmit={submit}>
      <textarea
        ref={field}
        aria-label={L("ui.ownMessage.field")}
        aria-describedby={hint}
        rows={Math.min(10, text.split("\n").length + 1)}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          keepEdit(message.id, e.target.value);
        }}
        onKeyDown={press}
      />
      <div className="msg__edit-row">
        <span id={hint} className="muted small">
          {L("ui.ownMessage.hint")}
        </span>
        <button type="button" className="link" onClick={onDone}>
          {L("ui.conversation.cancel")}
        </button>
        <button
          type="submit"
          className="btn btn--primary btn--xs"
          disabled={!ready}
        >
          {L("ui.ownMessage.save")}
        </button>
      </div>
    </form>
  );
}

// That its words are not the first ones, and since when.
function EditedMark({ message }: { message: Message }): ReactNode {
  if (message.editedAt === undefined) {
    return null;
  }
  const at = new Date(message.editedAt).toLocaleString(locale(), {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return (
    <span className="msg__edited" title={L("ui.ownMessage.editedAt", { at })}>
      {L("ui.ownMessage.edited")}
    </span>
  );
}

// A message's words as it was left: the ones it has, with a mark when they are not the first; open to change; or what
// stands where they were.
export function MessageWords({
  children,
  editing,
  hasFiles,
  message,
  onDone,
}: {
  children: ReactNode;
  editing: boolean;
  hasFiles: boolean;
  message: Message;
  onDone: () => void;
}): ReactNode {
  if (message.deletedAt !== undefined) {
    return <p className="msg__gone">{L("ui.ownMessage.deleted")}</p>;
  }
  if (editing) {
    return (
      <EditOwnMessage message={message} hasFiles={hasFiles} onDone={onDone} />
    );
  }
  return (
    <>
      {children}
      <EditedMark message={message} />
    </>
  );
}
