// The call this person is in, over whatever page they are on, so the chat stays
// at hand (docs/postgres-calls.md). Who is here, and their names, come from
// PopOS; from the media, only what they look and sound like.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";

import type { CallPerson } from "../../../shared/calls";
import { L } from "../../../shared/lang";
import { cameraOffered, screenOffered } from "../call-devices";
import type { SharedKind } from "../call-devices";
import type { Seat } from "../call-media";
import {
  enterCall,
  leaveCall,
  mineNow,
  playSound,
  share,
  turn,
  useMine,
} from "../call-room";
import type { Mine } from "../call-room";
import { useCallIn } from "../calls";
import { stayAwake } from "../stay-awake";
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

type PictureOf = NonNullable<Seat["picture"]>;

const Picture = ({
  mirrored,
  picture,
}: {
  mirrored: boolean;
  picture: PictureOf;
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

// In the call, and not in its media: coming in, until it takes too long. Since
// when, for each time someone came in: drawn again, it counts on. By this page's
// own clock, which may not agree with the server's.
const COMING_MS = 10_000;
const missedSince = new Map<string, number>();
const missedFor = (entry: string): number => {
  const now = performance.now();
  const since = missedSince.get(entry) ?? now;
  missedSince.set(entry, since);
  return now - since;
};
const Missing = ({ entry }: { entry: string }): ReactNode => {
  const [late, setLate] = useState(() => missedFor(entry) >= COMING_MS);
  useEffect(() => {
    const timer = setTimeout(
      () => {
        setLate(true);
      },
      Math.max(0, COMING_MS - missedFor(entry))
    );
    return () => {
      clearTimeout(timer);
    };
  }, [entry]);
  return late ? L("ui.calls.noLine") : L("ui.calls.connecting");
};

const Marks = ({
  muted,
  shares,
}: {
  muted: boolean;
  shares: boolean;
}): ReactNode => (
  <>
    {shares && <Icon name="screen" size={13} />}
    {shares && <span className="sr-only">{L("ui.calls.sharing")}</span>}
    {muted && <Icon name="micOff" size={13} />}
    {muted && <span className="sr-only">{L("ui.calls.muted")}</span>}
  </>
);

const Person = ({
  callId,
  line,
  person,
  seat,
}: {
  callId: string;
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
  // LiveKit goes on saying so for a moment after they mute.
  const speaking = seat?.speaking === true && !muted;
  const entry =
    "joinedAt" in person ? `${callId}/${id}/${person.joinedAt}` : undefined;
  const here = seat !== undefined;
  useEffect(() => {
    if (here && entry !== undefined) {
      missedSince.delete(entry);
    }
  }, [entry, here]);
  // While this page has no line of its own, it knows nothing of theirs.
  const missing = line === "on" && !here ? entry : undefined;
  return (
    <li className={`call-seat ${speaking ? "is-speaking" : ""}`}>
      {seat?.picture ? (
        <Picture mirrored={self} picture={seat.picture} />
      ) : (
        <span aria-hidden="true">
          <PersonAvatar id={id} initials={initials(name)} size={56} />
        </span>
      )}
      {speaking && (
        <span className="call-seat__speaking">
          <Icon name="volume" size={14} />
          <span className="sr-only">{L("ui.calls.speaking")}</span>
        </span>
      )}
      <span className="call-seat__name">
        <span className="call-seat__who">
          <Marks muted={muted} shares={seat?.screen !== undefined} />
          <span className="call-seat__words">{label}</span>
        </span>
        {(missing !== undefined || seat?.unheard === true) && (
          <span className="call-seat__state">
            {missing === undefined ? (
              L("ui.calls.unheard")
            ) : (
              <Missing entry={missing} key={missing} />
            )}
          </span>
        )}
      </span>
    </li>
  );
};

// The screen someone else shows, in place of the large pictures. This person's own
// is only told of: shown here too, it would hold itself, over and over.
const Screen = ({
  id,
  picture,
}: {
  id: string;
  picture: PictureOf;
}): ReactNode => {
  const name = useStore((s) => personName(s, id));
  return (
    <figure className="call-screen">
      <Picture mirrored={false} picture={picture} />
      <figcaption role="status">
        {L("ui.calls.sharesScreen", { name })}
      </figcaption>
    </figure>
  );
};

const shownScreen = ({
  seats,
  shown,
}: Mine): { id: string; picture: PictureOf } | undefined => {
  const picture = shown === undefined ? undefined : seats.get(shown)?.screen;
  return shown === undefined || picture === undefined
    ? undefined
    : { id: shown, picture };
};

const YourShare = (): ReactNode => (
  <p className="call-sharing small">
    <Icon name="screen" size={14} />
    <span role="status">{L("ui.calls.youShare")}</span>
    <button
      className="btn btn--sm"
      onClick={() => {
        void share(false);
      }}
      type="button"
    >
      {L("ui.calls.stop")}
    </button>
  </p>
);

// Who came in and who left, for whoever doesn't see the faces change.
const Comings = ({ people }: { people: readonly CallPerson[] }): ReactNode => {
  const you = useStore((s) => s.you);
  const inside = people.filter((p) => "joinedAt" in p).map(({ id }) => id);
  const [before, setBefore] = useState(inside);
  const [said, setSaid] = useState("");
  if (inside.join("/") !== before.join("/")) {
    setBefore(inside);
    // Whoever was here before this person isn't news to them.
    if (before.includes(you) && inside.includes(you)) {
      const s = getState();
      const words = [
        ...inside
          .filter((id) => !before.includes(id))
          .map((id) => L("ui.calls.cameIn", { name: personName(s, id) })),
        ...before
          .filter((id) => !inside.includes(id))
          .map((id) => L("ui.calls.wentOut", { name: personName(s, id) })),
      ];
      if (words.length > 0) {
        setSaid(words.join(" "));
      }
    }
  }
  return (
    <span className="sr-only" role="status">
      {said}
    </span>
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

// The device goes on showing it in use: letting go of it would cost the first
// words of each turn, and make a wireless headset change its sound every time.
// Said once in each call.
let toldIn: string | undefined;
const tellStillOpen = (callId: string): void => {
  if (toldIn !== callId && mineNow()?.callId === callId) {
    toldIn = callId;
    toast(L("ui.calls.stillOpen"));
  }
};

const Controls = ({ mine }: { mine: Mine }): ReactNode => {
  const { callId, line, seats, silent } = mine;
  const you = useStore((s) => s.you);
  const own = seats.get(you);
  // Each by itself: a camera slow to open doesn't keep anyone from muting.
  const [turning, setTurning] = useState<ReadonlySet<SharedKind>>(new Set());
  const flip = async (kind: SharedKind, on: boolean): Promise<void> => {
    setTurning((now) => new Set(now).add(kind));
    await (kind === "screen" ? share(on) : turn(kind, on));
    if (kind === "microphone" && !on) {
      tellStillOpen(callId);
    }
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
      {screenOffered() && (
        <CallSwitch
          disabled={turning.has("screen") || line !== "on"}
          kind="screen"
          on={own?.screen !== undefined}
          onChange={(on) => {
            void flip("screen", on);
          }}
        />
      )}
    </>
  );
};

// The window or the button that led into the call goes as the call comes, and the
// call's own buttons go with it: whoever uses the keyboard goes on from what took
// their place, not from the top of the page. `out`: the line is lost, and other
// buttons took the place of the call's.
const nowhere = (): boolean =>
  document.activeElement === null || document.activeElement === document.body;
const useKeyboardPlace = (
  inside: boolean,
  out: boolean
): RefObject<HTMLElement | null> => {
  const stage = useRef<HTMLElement>(null);
  const asked = useStore((s) => s.dialog !== null);
  const placed = useRef<boolean>(undefined);
  useEffect(() => {
    if (inside && !asked && placed.current !== out) {
      placed.current = out;
      if (nowhere()) {
        stage.current?.focus({ preventScroll: true });
      }
    }
  }, [inside, asked, out]);
  useLayoutEffect(() => {
    const here = stage.current;
    return () => {
      const page = document.querySelector("main");
      if (page && here?.contains(document.activeElement) === true) {
        // Only now: a page that always takes the focus takes it at every click.
        page.tabIndex = -1;
        page.addEventListener(
          "blur",
          () => {
            page.removeAttribute("tabindex");
          },
          { once: true }
        );
        page.focus({ preventScroll: true });
      }
    };
  }, []);
  return stage;
};

const stageLook = (wide: boolean, screen: boolean): string =>
  ["call-stage", wide && "is-wide", screen && "has-screen"]
    .filter(Boolean)
    .join(" ");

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
  useEffect(() => (out ? undefined : stayAwake()), [out]);
  const you = useStore((s) => s.you);
  const screen = shownScreen(mine);
  const stage = useKeyboardPlace(
    people.some(({ id }) => id === you),
    out
  );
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
      className={stageLook(wide, screen !== undefined)}
      ref={stage}
      tabIndex={-1}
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
        <Comings people={people} />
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
      <CallTrouble kind="screen" trouble={trouble.screen} />
      {seats.get(you)?.screen && <YourShare />}
      {screen && <Screen key={screen.id} {...screen} />}
      {!out && (
        <ul
          className={`call-seats ${people.some(({ id }) => seats.get(id)?.picture) ? "has-pictures" : ""}`}
        >
          {people.map((person) => (
            <Person
              callId={callId}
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
