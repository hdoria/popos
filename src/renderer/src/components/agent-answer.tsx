// What a part of a page asks the server, and what it shows meanwhile
// (PostgresAgentPage.tsx, AgentMemories.tsx).
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";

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

// What a card shows until its answer comes, or when none does.
export const Waiting = ({
  answer,
}: {
  answer: Pick<Answer<unknown>, "failed" | "onRetry">;
}): ReactNode =>
  answer.failed ? (
    <p className="note note--error" role="alert">
      {L("ui.agentPage.couldntLoad")}{" "}
      <button
        className="text-btn"
        onClick={() => {
          answer.onRetry();
        }}
        type="button"
      >
        {L("ui.peopleRoles.tryAgain")}
      </button>
    </p>
  ) : (
    <p className="muted small" role="status">
      {L("ui.workspaceManager.loading")}
    </p>
  );
