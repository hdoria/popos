// Someone is calling this person, whatever screen they are on: a window over
// it, with sound, until they answer or it ends (docs/postgres-calls.md). Whoever
// answers is heard at once and not seen: the camera is theirs to turn on.
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import type { Call } from "../../../shared/calls";
import { L } from "../../../shared/lang";
import { lastWants } from "../call-devices";
import { enterCall, toldOver, useOver } from "../call-room";
import type { Over } from "../call-room";
import { isRung, useCalls } from "../calls";
import { ringTone } from "../ring-tone";
import { call as rpc } from "../rpc";
import {
  getState,
  initials,
  openDialog,
  personName,
  toast,
  useStore,
} from "../store";
import { PersonAvatar } from "./PersonPicture";
import { Icon } from "./ui";

import "../calls.css";

// With the page out of sight, the system's own notice, where the person allowed
// them.
function notice(title: string, tag: string): (() => void) | undefined {
  if (
    !document.hidden ||
    !("Notification" in window) ||
    Notification.permission !== "granted"
  ) {
    return undefined;
  }
  try {
    const shown = new Notification(title, { tag });
    const show = (): void => {
      window.focus();
      shown.close();
    };
    shown.addEventListener("click", show);
    return () => {
      shown.close();
    };
  } catch {
    // Android only lets a worker show one.
    return undefined;
  }
}

const Ring = ({ call }: { call: Call }): ReactNode => {
  const { id, startedBy } = call;
  const name = useStore((s) => personName(s, startedBy));
  const [busy, setBusy] = useState(false);
  const title = L("ui.calls.calling", { name });
  useEffect(() => ringTone(), []);
  useEffect(() => notice(title, `call:${id}`), [title, id]);
  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast(error instanceof Error ? error.message : L("ui.store.tryAgain"));
      setBusy(false);
    }
  };
  const answer = async (): Promise<void> => {
    await enterCall(
      { callId: id },
      { ...lastWants(), camera: false, microphone: true }
    );
    // Getting ready for a call, when this one came.
    if (getState().dialog?.kind === "call") {
      openDialog(null);
    }
  };
  const decline = async (): Promise<void> => {
    await rpc("declineCall", { callId: id });
  };
  return (
    <section aria-label={title} className="call-ring" role="alertdialog">
      <span aria-hidden="true">
        <PersonAvatar id={startedBy} initials={initials(name)} size={40} />
      </span>
      <strong className="call-ring__title" role="alert">
        {title}
      </strong>
      <span className="call-ring__answers">
        <button
          className="btn"
          disabled={busy}
          onClick={() => {
            void run(decline);
          }}
          type="button"
        >
          {L("ui.calls.decline")}
        </button>
        <button
          className="btn btn--primary"
          disabled={busy}
          onClick={() => {
            void run(answer);
          }}
          type="button"
        >
          <Icon name="call" size={14} /> {L("ui.calls.answer")}
        </button>
      </span>
    </section>
  );
};

const overWords = (over: Over, nameOf: (id: string) => string): string => {
  if ("because" in over) {
    return over.because;
  }
  if ("personId" in over) {
    const name = nameOf(over.personId);
    return over.why === "declined"
      ? L("ui.calls.declined", { name })
      : L("ui.calls.unanswered", { name });
  }
  return over.why === "out" ? L("ui.calls.out") : L("ui.calls.over");
};

// Over every screen: who is calling, and why the call this person was in ended.
export const CallRings = (): ReactNode => {
  const you = useStore((s) => s.you);
  const rung = useCalls().filter((call) => isRung(call, you));
  const over = useOver();
  useEffect(() => {
    if (over) {
      toast(overWords(over, (id) => personName(getState(), id)));
      toldOver();
    }
  }, [over]);
  return rung.length === 0 ? null : (
    <div className="call-rings">
      {rung.map((call) => (
        <Ring call={call} key={call.id} />
      ))}
    </div>
  );
};
