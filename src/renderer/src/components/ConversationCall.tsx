// A call from its conversation (docs/postgres-calls.md): the button that starts
// one, and the card of the one under way, for whoever isn't in it.
import type { ReactNode } from "react";

import { L, locale } from "../../../shared/lang";
import type { Conversation } from "../../../shared/types";
import { useMine } from "../call-room";
import { isIn, isRung, offersCalls, useCallIn } from "../calls";
import { useAgentAccess } from "../postgres-agents";
import { initials, openDialog, personName, useStore } from "../store";
import { useAgentOf } from "./CallAgent";
import { PersonAvatar } from "./PersonPicture";
import { Icon } from "./ui";

import "../calls.css";

const FACES = 4;

export const CallButton = ({
  conversation,
}: {
  conversation: Conversation;
}): ReactNode => {
  const { id, kind, pair } = conversation;
  const call = useCallIn(id);
  const agent = useAgentOf(id);
  const service = useAgentAccess()?.service;
  // With one person or one agent it is a call, and in a channel a meeting.
  const toOne = pair === true || kind === "dm";
  let title = L("ui.calls.startHere");
  if (toOne) {
    title = pair === true ? L("ui.calls.callThem") : L("ui.calls.callAgent");
  }
  const answers = agent?.archived !== true && service === "available";
  return call !== undefined ||
    (kind === "dm" && !answers) ||
    !offersCalls(conversation) ? null : (
    <button
      className="btn btn--ghost topbar__call"
      onClick={() => {
        openDialog({ id, kind: "call" });
      }}
      title={title}
      type="button"
    >
      <Icon name={toOne ? "call" : "camera"} size={14} />{" "}
      {toOne ? L("ui.calls.call") : L("ui.calls.meeting")}
    </button>
  );
};

export const CallCard = ({
  conversationId,
}: {
  conversationId: string;
}): ReactNode => {
  const call = useCallIn(conversationId);
  const mine = useMine();
  const you = useStore((s) => s.you);
  const inside = (call?.people ?? []).filter((p) => "joinedAt" in p);
  const names = useStore((s) => inside.map(({ id }) => personName(s, id)));
  // Someone being called answers in the window that rings (CallRing.tsx).
  if (!call || mine?.callId === call.id || isRung(call, you)) {
    return null;
  }
  const mineElsewhere = isIn(call, you);
  return (
    <section aria-label={L("ui.calls.underWay")} className="call-card">
      <span aria-hidden="true" className="call-card__faces">
        {inside.slice(0, FACES).map(({ id }, i) => (
          <PersonAvatar
            id={id}
            initials={initials(names[i] ?? "")}
            key={id}
            size={28}
          />
        ))}
      </span>
      <span className="call-card__text">
        <strong>{L("ui.calls.underWay")}</strong>
        <span className="muted small">
          {mineElsewhere
            ? L("ui.calls.youElsewhere")
            : new Intl.ListFormat(locale(), { type: "conjunction" }).format(
                names
              )}
        </span>
      </span>
      <button
        className="btn btn--primary btn--sm"
        onClick={() => {
          openDialog({ id: conversationId, kind: "call" });
        }}
        type="button"
      >
        {mineElsewhere ? L("ui.calls.enterHere") : L("ui.calls.enter")}
      </button>
    </section>
  );
};
