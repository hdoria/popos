// What a routine can look up by itself, where it opens: the calendar's panel and Leve's routine page. The server
// answers for the next run (docs/postgres-routines.md), and whoever opens it sees kinds of source, never which page,
// folder or skill. Read when it opens, not with the page: each routine costs the server a look at who reads the channel.
import { useCallback, useLayoutEffect } from "react";
import type { ReactNode } from "react";

import { L, locale } from "../../../shared/lang";
import type {
  Routine,
  RoutineSource,
  RoutineSources as Sources,
} from "../../../shared/types";
import { call } from "../rpc";
import { onPostgres, serves } from "../served";
import { useReadAgain } from "../use-read-again";
import { NoAnswerCame, Place } from "./agent-answer";

export const showsSources = (): boolean =>
  onPostgres() && serves("routineSources");

const WORDS: Record<RoutineSource, string> = {
  documents: "ui.routineSources.documents",
  services: "ui.routineSources.services",
  skills: "ui.routineSources.skills",
  threads: "ui.routineSources.threads",
  wiki: "ui.routineSources.wiki",
};

const joined = (type: "conjunction" | "disjunction", words: string[]): string =>
  new Intl.ListFormat(locale(), { type }).format(words);

// The names come only to whoever may read them.
const service = (names?: string[]): string =>
  names === undefined
    ? L(WORDS.services)
    : L("ui.routineSources.named", {
        count: names.length,
        names: joined("conjunction", names),
      });

// A run reads the team's own sources or one service, never both.
const worded = ({ kinds, services }: Sources): string => {
  const own = kinds.filter((kind) => kind !== "services");
  return joined("disjunction", [
    ...(own.length === 0
      ? []
      : [
          joined(
            "conjunction",
            own.map((kind) => L(WORDS[kind]))
          ),
        ]),
    ...(kinds.includes("services") ? [service(services)] : []),
  ]);
};

const Told = ({
  shared,
  sources,
}: {
  shared: boolean;
  sources: Sources;
}): ReactNode => {
  if (sources.review === true) {
    return (
      <p>
        {L(
          shared
            ? "ui.routineSources.reviewShared"
            : "ui.routineSources.reviewOwn"
        )}
      </p>
    );
  }
  if (sources.kinds.length === 0) {
    return <p>{L("ui.routineSources.nothing")}</p>;
  }
  return (
    <>
      <p>{L("ui.routineSources.reads", { list: worded(sources) })}</p>
      <p className="muted small">{L("ui.routineSources.onlyReads")}</p>
    </>
  );
};

const Asked = ({
  onSize,
  routine,
}: {
  onSize?: () => void;
  routine: Routine;
}): ReactNode => {
  const { id, scope } = routine;
  const read = useCallback(
    async () => await call("routineSources", { id }),
    [id]
  );
  // The store lists every routine anew when one changes, or when who reads or answers does.
  const { found, retry, said } = useReadAgain(read, routine);
  useLayoutEffect(() => {
    onSize?.();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the first two say what it shows is another
  }, [found, said, onSize]);
  const shown =
    found === undefined ? (
      <p className="muted small">{L("ui.workspaceManager.loading")}</p>
    ) : (
      <Told shared={scope === "channel"} sources={found} />
    );
  return (
    <Place className="rt-sources" name={L("ui.routineSources.title")}>
      {/* It stays from the wait to the answer, so a screen reader says the answer too. A failure is said apart, and
          empties it: a list from before says nothing of now once the server can't be asked. */}
      <div role="status">{!said && shown}</div>
      {said && <NoAnswerCame onRetry={retry} />}
    </Place>
  );
};

// onSize: it may have grown or shrunk. Another routine starts anew, and an answer about this one never reaches it.
export const RoutineSources = ({
  onSize,
  routine,
}: {
  onSize?: () => void;
  routine: Routine;
}): ReactNode =>
  showsSources() ? (
    <Asked
      key={routine.id}
      routine={routine}
      {...(onSize === undefined ? {} : { onSize })}
    />
  ) : null;
