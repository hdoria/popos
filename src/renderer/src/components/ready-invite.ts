// The window with an invite's link says whom it is for as the server kept it,
// not as it was typed: a team may have got another name with the form open.
import { useEffect } from "react";

import type { PendingInvite } from "../../../shared/administration";
import { L } from "../../../shared/lang";
import type { Dialog } from "../store";
import { openDialog, roleLabel, useStore } from "../store";

type ReadyInvite = Extract<Dialog, { kind: "invite-ready" }>;

export const inTeams = (teams: readonly string[] = []): string =>
  teams.length > 0 ? L("ui.invite.inTeams", { teams: teams.join(", ") }) : "";

// `invite.scope`: what they will see, in words. The list of invites doesn't say
// it, so it stays as it was chosen.
export const readyInvite = (
  opened: Pick<ReadyInvite, "email" | "link"> &
    Required<Pick<ReadyInvite, "invite">>,
  says: Pick<PendingInvite, "about" | "name" | "role" | "teams">
): ReadyInvite => ({
  ...opened,
  kind: "invite-ready",
  ...(says.name === undefined || says.name === "" ? {} : { name: says.name }),
  summary: [
    roleLabel(says.role),
    says.about.trim(),
    opened.invite.scope ?? "",
    inTeams(says.teams),
  ]
    .filter((part) => part !== "")
    .join(" · "),
});

// The link is shown only once, so its window opens before the list of invites
// is read again, and follows it from then on. A list that doesn't come leaves
// the window as it is.
export const useKeptInvite = (list: readonly PendingInvite[] | null): void => {
  const ready = useStore((s) =>
    s.dialog?.kind === "invite-ready" ? s.dialog : null
  );
  useEffect(() => {
    const invite = ready?.invite;
    const kept = list?.find((i) => i.id === invite?.id);
    if (!ready || !invite || !kept) {
      return;
    }
    const { email, link } = ready;
    const now = readyInvite({ invite, link, ...(email && { email }) }, kept);
    if (now.name !== ready.name || now.summary !== ready.summary) {
      openDialog(now);
    }
  }, [list, ready]);
};
