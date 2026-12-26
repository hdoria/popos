import { useCallback } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { loadRuns, openingRevision, useStore } from "../store";
import { useReadAgain } from "../use-read-again";

// The runs of routines from before what the app opened with, back to `from`, for the page that draws them beside
// this. It only shows when they didn't come: days without them would read as days without a run.
export const OlderRuns = ({ from }: { from: number }): ReactNode => {
  const read = useCallback(async () => {
    await loadRuns(from);
  }, [from]);
  // A new opening has none of them: after the connection came back, say.
  const opening = useStore(openingRevision);
  const { retry, said } = useReadAgain(read, opening);
  return said ? (
    <p className="note note--error rt-older" role="alert">
      {L("ui.routines.couldntLoadTheEarlierRuns")}{" "}
      <button className="text-btn" onClick={retry} type="button">
        {L("ui.conversation.tryAgain")}
      </button>
    </p>
  ) : null;
};
