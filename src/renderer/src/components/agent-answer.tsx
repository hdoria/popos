// What a part of a page asks the server, and what it shows meanwhile
// (PostgresAgentPage.tsx, AgentMemories.tsx, RoutineSources.tsx).
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import type { RefObject, ReactNode } from "react";

import { L, locale } from "../../../shared/lang";

export interface Answer<T> {
  failed: boolean;
  onRetry: () => void;
  value?: T;
}

// Read when the page opens and again each time `rev` changes. The last answer
// stays while a newer one comes.
export const useAnswer = <T,>(
  read: () => Promise<T>,
  rev: unknown
): Answer<T> => {
  const [value, setValue] = useState<T>();
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    const ask = async (): Promise<void> => {
      try {
        const found = await read();
        if (live) {
          setValue(found);
          setFailed(false);
        }
      } catch {
        if (live) {
          setFailed(true);
        }
      }
    };
    void ask();
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each one says the answer is old
  }, [read, rev, tries]);
  return {
    failed,
    onRetry: () => {
      setTries((n) => n + 1);
    },
    ...(value === undefined ? {} : { value }),
  };
};

// Lists that come this close to each other, in milliseconds, are said together.
const TOGETHER = 1000;

// The names of the lists of a page: on their way, just here, and in the last
// sentence said.
interface Told {
  came: string[];
  said: string[];
  waits: string[];
}
type Step = { kind: "came" | "left" | "waits"; name: string } | { kind: "say" };

const tell = (told: Told, step: Step): Told => {
  if (step.kind === "say") {
    return { ...told, came: [], said: told.came };
  }
  const { kind, name } = step;
  if (kind !== "left") {
    return { ...told, [kind]: [...told[kind], name] };
  }
  const came = told.came.filter((n) => n !== name);
  // Without one of its names it is another sentence, and would be said again. So
  // would the wait for the others, which was already heard.
  return told.said.includes(name)
    ? { came, said: [], waits: [] }
    : { ...told, came, waits: told.waits.filter((n) => n !== name) };
};

const words = ({ said, waits }: Told): string => {
  if (said.length > 0) {
    const names = new Intl.ListFormat(locale(), { type: "conjunction" });
    return L("ui.agentPage.loaded", { names: names.format(said) });
  }
  return waits.length > 0 ? L("ui.workspaceManager.loading") : "";
};

const Voice = createContext<((step: Step) => void) | undefined>(undefined);

// The one voice of a page with lists that come from the server, around them all:
// a screen reader hears once that they are loading, and then which ones came,
// never what is in them. It has to be on the page before what it says.
export const OneVoice = ({ children }: { children: ReactNode }): ReactNode => {
  const [told, step] = useReducer(tell, { came: [], said: [], waits: [] });
  const some = told.came.length > 0;
  useEffect(() => {
    const timer = some
      ? setTimeout(() => {
          step({ kind: "say" });
        }, TOGETHER)
      : undefined;
    return () => {
      clearTimeout(timer);
    };
  }, [some]);
  return (
    <Voice value={step}>
      <p className="sr-only" role="status">
        {words(told)}
      </p>
      {children}
    </Voice>
  );
};

const LostFocus = createContext<RefObject<boolean> | undefined>(undefined);

// Where an answer comes. The button that asked for it leaves the page then, and
// would take the focus with it, back to the top of the page: it goes to this
// place instead, by its name. Whoever had already gone elsewhere stays there.
export const Place = ({
  children,
  className = "",
  name,
}: {
  children: ReactNode;
  className?: string;
  name: string | undefined;
}): ReactNode => {
  const place = useRef<HTMLDivElement>(null);
  const lost = useRef(false);
  // After every render: the one that takes the button away is this one's too.
  useLayoutEffect(() => {
    if (lost.current) {
      lost.current = false;
      place.current?.focus({ preventScroll: true });
    }
  });
  return (
    <LostFocus value={lost}>
      <div
        aria-label={name}
        className={`answer-place ${className}`.trim()}
        ref={place}
        role={name === undefined ? undefined : "group"}
        tabIndex={-1}
      >
        {children}
      </div>
    </LostFocus>
  );
};

// What a place shows when no answer came, said at once.
export const NoAnswerCame = ({
  onRetry,
}: Pick<Answer<unknown>, "onRetry">): ReactNode => {
  const lost = useContext(LostFocus);
  // React calls what this returns just before it takes the button off the page,
  // the last moment the browser still says where the focus is.
  const button = useCallback(
    (el: HTMLButtonElement) => () => {
      if (lost !== undefined && el === document.activeElement) {
        lost.current = true;
      }
    },
    [lost]
  );
  return (
    <p className="note note--error" role="alert">
      {L("ui.agentPage.couldntLoad")}{" "}
      <button
        className="text-btn"
        onClick={() => {
          onRetry();
        }}
        ref={button}
        type="button"
      >
        {L("ui.peopleRoles.tryAgain")}
      </button>
    </p>
  );
};

// A list from the server, under the name its card has: the wait, the list, or
// the button that asks again. A newer answer to what is already here is not news.
// `bare`: what stands there now isn't the list, and has no name.
export const Answered = <T,>({
  answer: { failed, onRetry, value },
  bare = false,
  children,
  name,
}: {
  answer: Answer<T>;
  bare?: boolean;
  children: (value: T) => ReactNode;
  name: string;
}): ReactNode => {
  const say = useContext(Voice);
  const here = value === undefined ? "waits" : "came";
  const kind = failed ? undefined : here;
  useEffect(() => {
    if (kind !== undefined) {
      say?.({ kind, name });
    }
    return () => {
      say?.({ kind: "left", name });
    };
  }, [kind, name, say]);
  return (
    <Place name={bare ? undefined : name}>
      {failed && <NoAnswerCame onRetry={onRetry} />}
      {!failed && value === undefined && (
        <p className="muted small">{L("ui.workspaceManager.loading")}</p>
      )}
      {!failed && value !== undefined && children(value)}
    </Place>
  );
};
