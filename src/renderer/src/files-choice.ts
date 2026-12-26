// The person's choice to send a message's files to the agents it calls, in the
// composer. It holds for the exact files, for whom they go to and for what the
// option said when it was ticked: another selection, agent or reach needs a new
// click. When someone else changed the reach, or took an agent from those it
// calls or brought one in, nothing the person did tells them that the tick
// went: `cleared` says so.
import { useState } from "react";

// What would go, and to whom.
export interface FilesOffer {
  // Any file, or pictures and PDFs only.
  any: boolean;
  items: readonly object[];
  to: string;
}

export const stands = (chosen: FilesOffer, now: FilesOffer): boolean =>
  chosen.items === now.items && chosen.to === now.to && chosen.any === now.any;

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

// The field being written.
interface Field {
  // Another conversation has another one.
  draft: object;
  text: string;
}

interface Held {
  chosen: boolean;
  cleared: boolean;
  field: Field;
  now: FilesOffer;
  // Whether the option is there at all.
  offered: boolean;
}

// Whether the person made the change: they opened another conversation, picked
// other files, or wrote something that calls other agents. With the same words,
// the agents changed by what someone else did.
const isTheirs = (last: Held, field: Field, now: FilesOffer): boolean =>
  last.field.draft !== field.draft ||
  last.now.items !== now.items ||
  (last.now.to !== now.to && last.field.text !== field.text);

export function useFilesChoice(
  field: Field,
  offered: boolean,
  now: FilesOffer
) {
  const [last, setLast] = useState<Held>({
    chosen: false,
    cleared: false,
    field,
    now,
    offered,
  });
  let held = last;
  // A choice to lose, or one that went and was said.
  const live = last.chosen || last.cleared;
  // Before anything of this render is shown.
  if (
    last.field.draft !== field.draft ||
    last.offered !== offered ||
    !stands(last.now, now)
  ) {
    held = {
      chosen: false,
      cleared: live && !isTheirs(last, field, now),
      field,
      now,
      offered,
    };
    setLast(held);
  } else if (live && last.field.text !== field.text) {
    // Other words for the same agents: what comes next is compared with them.
    // Only then, since each key draws the field twice for it.
    held = { ...last, field };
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
