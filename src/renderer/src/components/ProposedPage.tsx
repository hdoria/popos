// A wiki page an agent proposes, on its card (PostgresToolApprovals.tsx): the page whole, or the lines of it that go and
// those that come in their place. In plain text, as the wiki would keep them: a link shows where it goes, and nothing is
// left out of sight.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import type { ToolProposalView } from "../../../shared/tool-approvals";
import { ScrolledText } from "./ScrolledText";

type PageView = Extract<
  ToolProposalView,
  { tool: "create_wiki_page" | "edit_wiki_page" }
>;

function Passage({
  label,
  side,
  text,
}: {
  label: string;
  side: "after" | "before";
  text: string;
}): ReactNode {
  return (
    <div className={`approval__passage approval__passage--${side}`}>
      <p className="approval__passage-label">{label}</p>
      {text.trim() === "" ? (
        <p className="approval__why">{L("ui.toolApprovals.pageRemoves")}</p>
      ) : (
        <ScrolledText label={label} text={text} />
      )}
    </div>
  );
}

export function ProposedPage({ proposal }: { proposal: PageView }): ReactNode {
  const { status, title } = proposal;
  const isNew = proposal.tool === "create_wiki_page";
  return (
    <>
      <h3 className="approval__title" tabIndex={-1}>
        {isNew
          ? L("ui.toolApprovals.addPage")
          : L("ui.toolApprovals.changePage")}{" "}
        <strong>{title}</strong>
      </h3>
      {isNew ? (
        <ScrolledText
          label={L("ui.toolApprovals.pageWords")}
          text={proposal.body}
        />
      ) : (
        <>
          <Passage
            label={L("ui.toolApprovals.pageBefore")}
            side="before"
            text={proposal.before}
          />
          <Passage
            label={L("ui.toolApprovals.pageAfter")}
            side="after"
            text={proposal.after}
          />
          <p className="approval__why">{L("ui.toolApprovals.pageRest")}</p>
        </>
      )}
      {status === "pending" && (
        <p className="approval__why">{L("ui.toolApprovals.pageEveryone")}</p>
      )}
    </>
  );
}
