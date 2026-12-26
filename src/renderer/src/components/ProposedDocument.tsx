// A document an agent proposes, on its card (PostgresToolApprovals.tsx): its name, its folder and all it says, in plain
// text, as it would be saved. The server names the folder only while whoever reads the card sees it.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import type { ToolProposalView } from "../../../shared/tool-approvals";
import { ScrolledText } from "./ScrolledText";

type DocumentView = Extract<ToolProposalView, { tool: "create_document" }>;

export function ProposedDocument({
  proposal,
}: {
  proposal: DocumentView;
}): ReactNode {
  const { content, folder, name, status, waits } = proposal;
  const pending = status === "pending";
  return (
    <>
      <h3 className="approval__title" tabIndex={-1}>
        {L("ui.toolApprovals.addDocument")} <strong>{name}</strong>
      </h3>
      {folder !== undefined && (
        <p className="approval__why">
          {L("ui.toolApprovals.documentFolder", { folder })}
        </p>
      )}
      {folder === undefined && pending && (
        <p className="approval__why">
          {L("ui.toolApprovals.documentNoFolder")}
        </p>
      )}
      <ScrolledText
        label={L("ui.toolApprovals.documentWords")}
        text={content}
      />
      {pending && waits === true && (
        <p className="approval__why">{L("ui.toolApprovals.documentWaits")}</p>
      )}
      {pending && (
        <p className="approval__why">{L("ui.toolApprovals.documentReaders")}</p>
      )}
    </>
  );
}
