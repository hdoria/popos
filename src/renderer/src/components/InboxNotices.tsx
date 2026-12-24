// "For you", what there is only to read: the messages of channels that call me
// or answer in a thread I follow (Inbox.notices). What waits on a decision has
// its own sections, above (InboxPage in Pages.tsx).
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { INBOX_NOTICES } from "../../../shared/inbox-notices";
import { L } from "../../../shared/lang";
import type { InboxNotice } from "../../../shared/types";
import { productName } from "../brand";
import {
  agentById,
  channelTitle,
  navigate,
  noticesToRead,
  openThread,
  personName,
  readNotices,
  readThreadNotices,
  toast,
  useStore,
} from "../store";
import type { State } from "../store";
import { time } from "./ui";

// A thread on the screen reads what called me in it, and what arrives there.
// Shown is not the same as open: it may still be loading, or not be here.
export function useReadThread(rootId: string, shown: boolean): void {
  const waiting = useStore((s) =>
    (s.inbox.notices ?? [])
      .filter((n) => n.threadId === rootId)
      .map((n) => n.id)
      .join(" ")
  );
  // Of the ones the page doesn't list, some may be here.
  const more = useStore((s) => s.inbox.moreNotices === true);
  useEffect(() => {
    const read = async (): Promise<void> => {
      try {
        await readThreadNotices(rootId);
      } catch {
        // It stays "For you", and the next message there tries again.
      }
    };
    if (shown && (waiting !== "" || more)) {
      void read();
    }
  }, [more, rootId, shown, waiting]);
}

function whoWrote(s: State, { author }: InboxNotice): string {
  if (author.kind === "person") {
    return personName(s, author.id ?? "");
  }
  return author.kind === "agent"
    ? (agentById(s, author.id)?.name ?? L("ui.conversation.agent3"))
    : productName();
}

function open({ conversationId, id, threadId }: InboxNotice): void {
  navigate({
    id: conversationId,
    kind: "conversation",
    message: threadId ?? id,
  });
  if (threadId !== undefined) {
    openThread(threadId, id);
  }
}

const ToRead = ({
  busy,
  notice,
  onRead,
}: {
  busy: boolean;
  notice: InboxNotice;
  onRead: () => void;
}): ReactNode => {
  const says = useStore((s) => {
    const at = s.conversations.find((c) => c.id === notice.conversationId);
    const channel = at ? channelTitle(at) : "";
    const name = whoWrote(s, notice);
    return notice.why === "mention"
      ? L("ui.notices.mentioned", { channel, name })
      : L("ui.notices.repliedInThread", { channel, name });
  });
  return (
    <li className="to-read">
      <button
        className="to-read__open"
        onClick={() => {
          open(notice);
        }}
        type="button"
      >
        <span className="to-read__who muted small">
          {says} · {time(notice.at)}
        </span>
        <span className="to-read__text">
          {notice.text || L("ui.notices.onlyFiles")}
        </span>
      </button>
      <button
        aria-label={L("ui.notices.markOne", { what: says })}
        className="btn btn--ghost btn--sm"
        disabled={busy}
        onClick={onRead}
        type="button"
      >
        {L("ui.notices.markRead")}
      </button>
    </li>
  );
};

export const NoticesToRead = (): ReactNode => {
  const notices = useStore(noticesToRead);
  const more = useStore((s) => s.inbox.moreNotices === true);
  const [busy, setBusy] = useState(false);
  const read = async (ids: string[]): Promise<void> => {
    setBusy(true);
    try {
      await readNotices(ids);
    } catch {
      toast(L("ui.notices.failed"));
    }
    setBusy(false);
  };
  if (notices.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="to-read">
      <div className="caps-title to-read__title">
        <span id="to-read">
          {L("ui.notices.toRead", { count: notices.length })}
        </span>
        <button
          className="link"
          disabled={busy}
          onClick={() => {
            void read(notices.map((n) => n.id));
          }}
          type="button"
        >
          {L("ui.notices.markAll")}
        </button>
      </div>
      {more && (
        <p className="muted small">
          {L("ui.notices.newest", { count: INBOX_NOTICES })}
        </p>
      )}
      <ul className="to-read__list">
        {notices.map((n) => (
          <ToRead
            busy={busy}
            key={n.id}
            notice={n}
            onRead={() => {
              void read([n.id]);
            }}
          />
        ))}
      </ul>
    </section>
  );
};
