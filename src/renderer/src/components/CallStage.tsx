// The call this person is in, over whatever page they are on, so the chat stays
// at hand (docs/postgres-calls.md). Who is here, and their names, come from
// PopOS; from the media, only what they look and sound like.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import type { CallPerson } from "../../../shared/calls";
import { L } from "../../../shared/lang";
import { cameraOffered } from "../call-devices";
import type { DeviceKind } from "../call-devices";
import type { Seat } from "../call-media";
import { enterCall, leaveCall, playSound, turn, useMine } from "../call-room";
import type { Mine } from "../call-room";
import { useCallIn } from "../calls";
import {
  conversationTitle,
  getState,
  initials,
  markRead,
  navigate,
  personName,
  toast,
  useStore,
} from "../store";
import { CallSwitch, CallTrouble } from "./CallSwitch";
import { PersonAvatar } from "./PersonPicture";
import { Icon } from "./ui";

import "../calls.css";

const Picture = ({
  mirrored,
  picture,
}: {
  mirrored: boolean;
  picture: NonNullable<Seat["picture"]>;
}): ReactNode => {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = video.current;
    if (element) {
      picture.attach(element);
    }
    return () => {
      if (element) {
        picture.detach(element);
      }
    };
  }, [picture]);
  return (
    <video
      autoPlay
      className={mirrored ? "is-mirrored" : undefined}
      muted
      playsInline
      ref={video}
    />
  );
};

// In the call, and not in its media: coming in, until it takes too long.
const COMING_MS = 10_000;
const Missing = (): ReactNode => {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setLate(true);
    }, COMING_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  return late ? L("ui.calls.noLine") : L("ui.calls.connecting");
};

const Person = ({
  line,
  person,
  seat,
}: {
  line: Mine["line"];
  person: CallPerson;
  seat: Seat | undefined;
}): ReactNode => {
  const { id } = person;
  const name = useStore((s) => personName(s, id));
  const self = useStore((s) => s.you === id);
  let label = self ? L("ui.calls.you") : name;
  if ("ringsUntil" in person) {
    label = L("ui.calls.ringing", { name });
  }
  const muted = seat?.muted === true;
  // While this page has no line of its own, it knows nothing of theirs.
  const missing = line === "on" && "joinedAt" in person && seat === undefined;
  return (
    <li className={`call-seat ${seat?.speaking === true ? "is-speaking" : ""}`}>
      {seat?.picture ? (
        <Picture mirrored={self} picture={seat.picture} />
      ) : (
        <span aria-hidden="true">
          <PersonAvatar id={id} initials={initials(name)} size={56} />
        </span>
      )}
      <span className="call-seat__name">
        {muted && <Icon name="micOff" size={13} />}
        {muted && <span className="sr-only">{L("ui.calls.muted")}</span>}
        <span className="call-seat__words">{label}</span>
        {(missing || seat?.unheard === true) && (
          <span className="call-seat__state">
            {missing ? <Missing /> : L("ui.calls.unheard")}
          </span>
        )}
      </span>
    </li>
  );
};

const lineWords = (line: Mine["line"], alone: boolean): string | undefined =>
  ({
    connecting: L("ui.calls.connecting"),
    elsewhere: L("ui.calls.movedElsewhere"),
    lost: L("ui.calls.lost"),
    on: alone ? L("ui.calls.onlyYou") : undefined,
    retrying: L("ui.calls.retrying"),
  })[line];

// What the server refuses is said, in its own words.
const run = async (work: () => Promise<void>): Promise<void> => {
  try {
    await work();
  } catch (error) {
    toast(error instanceof Error ? error.message : L("ui.store.tryAgain"));
  }
};

const Controls = ({ mine }: { mine: Mine }): ReactNode => {
  const { line, seats, silent } = mine;
  const you = useStore((s) => s.you);
  const own = seats.get(you);
  // Each by itself: a camera slow to open doesn't keep anyone from muting.
  const [turning, setTurning] = useState<ReadonlySet<DeviceKind>>(new Set());
  const flip = async (kind: DeviceKind, on: boolean): Promise<void> => {
    setTurning((now) => new Set(now).add(kind));
    await turn(kind, on);
    setTurning((now) => new Set([...now].filter((one) => one !== kind)));
  };
  return (
    <>
      {silent && line === "on" && (
        <button
          className="btn btn--primary btn--sm"
          onClick={() => {
            void run(playSound);
          }}
          type="button"
        >
          <Icon name="volume" size={14} /> {L("ui.calls.hearThem")}
        </button>
      )}
      <CallSwitch
        disabled={turning.has("microphone") || line === "connecting"}
        kind="microphone"
        on={own?.muted === false}
        onChange={(on) => {
          void flip("microphone", on);
        }}
      />
      <CallSwitch
        disabled={
          turning.has("camera") || line === "connecting" || !cameraOffered()
        }
        kind="camera"
        on={own?.picture !== undefined}
        onChange={(on) => {
          void flip("camera", on);
        }}
      />
    </>
  );
};

const Stage = ({ mine }: { mine: Mine }): ReactNode => {
  const { callId, conversationId, line, seats, trouble, wants } = mine;
  const call = useCallIn(conversationId);
  const title = useStore((s) => {
    const conversation = s.conversations.find((c) => c.id === conversationId);
    return conversation ? conversationTitle(s, conversation) : "";
  });
  const view = useStore((s) => s.view);
  // Going somewhere else is asking to see it.
  const [wideOver, setWideOver] = useState<typeof view>(null);
  const wide = wideOver !== null && wideOver === view;
  // Over the messages, nobody is reading them.
  useEffect(() => {
    if (wide) {
      window.tucano.viewing(null);
    }
    return () => {
      if (!wide) {
        return;
      }
      const { view: seen } = getState();
      if (seen?.kind === "conversation") {
        window.tucano.viewing(seen.id);
        if (!document.hidden) {
          markRead(seen.id);
        }
      }
    };
  }, [wide]);
  const [busy, setBusy] = useState(false);
  const people = call?.people ?? [];
  const words = lineWords(line, people.length === 1);
  const out = line === "lost" || line === "elsewhere";
  // In it from another page, there is nothing to leave here.
  const away = line === "elsewhere" ? L("ui.modal.close") : L("ui.calls.leave");
  const comeBack = async (): Promise<void> => {
    setBusy(true);
    await run(async () => {
      await enterCall({ callId }, wants);
    });
    setBusy(false);
  };
  return (
    <section
      aria-label={L("ui.calls.yourCall")}
      className={`call-stage ${wide ? "is-wide" : ""}`}
    >
      <header className="call-stage__bar">
        <button
          className="call-stage__name"
          onClick={() => {
            navigate({ id: conversationId, kind: "conversation" });
          }}
          title={L("ui.calls.openTheConversation")}
          type="button"
        >
          <span
            aria-hidden="true"
            className={`call-stage__live ${line === "on" ? "is-on" : ""}`}
          />
          <strong>{title}</strong>
        </button>
        {words !== undefined && (
          <span className="call-stage__line muted small" role="status">
            {words}
          </span>
        )}
        <span className="grow" />
        {out ? (
          <button
            className="btn btn--sm"
            disabled={busy}
            onClick={() => {
              void comeBack();
            }}
            type="button"
          >
            {line === "lost"
              ? L("ui.calls.enterAgain")
              : L("ui.calls.enterHere")}
          </button>
        ) : (
          <>
            <Controls mine={mine} />
            <button
              aria-label={wide ? L("ui.calls.shrink") : L("ui.calls.expand")}
              className="call-switch is-plain"
              onClick={() => {
                setWideOver(wide ? null : view);
              }}
              title={wide ? L("ui.calls.shrink") : L("ui.calls.expand")}
              type="button"
            >
              <Icon name={wide ? "shrink" : "expand"} size={16} />
            </button>
          </>
        )}
        <button
          aria-label={away}
          className={`call-switch ${line === "elsewhere" ? "is-plain" : "is-leave"}`}
          onClick={() => {
            void leaveCall();
          }}
          title={away}
          type="button"
        >
          <Icon name={line === "elsewhere" ? "x" : "hangUp"} size={18} />
        </button>
      </header>
      <CallTrouble kind="microphone" trouble={trouble.microphone} />
      <CallTrouble kind="camera" trouble={trouble.camera} />
      {!out && (
        <ul
          className={`call-seats ${people.some(({ id }) => seats.get(id)?.picture) ? "has-pictures" : ""}`}
        >
          {people.map((person) => (
            <Person
              key={person.id}
              line={line}
              person={person}
              seat={seats.get(person.id)}
            />
          ))}
        </ul>
      )}
    </section>
  );
};

export const CallStage = (): ReactNode => {
  const mine = useMine();
  return mine ? <Stage key={mine.callId} mine={mine} /> : null;
};
