// The person's choice to send a message's files to the agents it calls, in the
// composer. It holds for the exact files, for whom they go to and for what the
// option said when it was ticked: another selection, agent or reach needs a new
// click. When only the reach changed, by what an administrator did, nothing the
// person did tells them that the tick went: `cleared` says so.
import { useState } from "react";

// What would go, and to whom.
export interface FilesOffer {
  // Any file, or pictures and PDFs only.
  any: boolean;
  items: readonly object[];
  to: string;
}

const sameFiles = (was: FilesOffer, now: FilesOffer): boolean =>
  was.items === now.items && was.to === now.to;

export const stands = (chosen: FilesOffer, now: FilesOffer): boolean =>
  sameFiles(chosen, now) && chosen.any === now.any;

// What the option says. A person has one computer at a time
// (src/core/postgres/computers.ts), so of several agents one runs code, and
// another that asks meanwhile answers without it.
export const filesWords = (
  any: boolean,
  agents: number
): { hint: string; label: string } => {
  if (!any) {
    return {
      hint: "ui.postgresAgents.shareFilesHint",
      label: "ui.postgresAgents.shareFiles",
    };
  }
  return agents > 1
    ? {
        hint: "ui.postgresAgents.shareAllFilesOneRunsHint",
        label: "ui.postgresAgents.shareAllFilesOneRuns",
      }
    : {
        hint: "ui.postgresAgents.shareAllFilesHint",
        label: "ui.postgresAgents.shareAllFiles",
      };
};

interface Held {
  chosen: boolean;
  cleared: boolean;
  // The field being written, which another conversation changes.
  draft: object;
  now: FilesOffer;
  // Whether the option is there at all.
  offered: boolean;
}

export function useFilesChoice(
  draft: object,
  offered: boolean,
  now: FilesOffer
) {
  const [last, setLast] = useState<Held>({
    chosen: false,
    cleared: false,
    draft,
    now,
    offered,
  });
  let held = last;
  // Before anything of this render is shown.
  if (
    last.draft !== draft ||
    last.offered !== offered ||
    !stands(last.now, now)
  ) {
    const theirs = last.draft !== draft || !sameFiles(last.now, now);
    held = {
      chosen: false,
      cleared: !theirs && (last.chosen || last.cleared),
      draft,
      now,
      offered,
    };
    setLast(held);
  }
  return {
    choose: (chosen: boolean): void => {
      setLast({ ...held, chosen, cleared: false });
    },
    chosen: held.chosen,
    cleared: held.cleared,
  };
}
