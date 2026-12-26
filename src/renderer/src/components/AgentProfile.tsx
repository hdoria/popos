// What an agent's page changes (components/PostgresAgentPage.tsx): who it is,
// at the top, what it does and the model it answers through. Nothing reaches
// the server before the save, which sends only what changed here.
import { useState } from "react";
import type { ReactNode } from "react";

import { AGENT_LIMITS } from "../../../shared/agents";
import {
  instructionLengthNote,
  RECOMMENDED_INSTRUCTION_LENGTH,
} from "../../../shared/instructions";
import { L } from "../../../shared/lang";
import type { Agent } from "../../../shared/types";
import {
  discardEdits,
  editAgent,
  editsOf,
  editsRefused,
  editsSaved,
  editsUnanswered,
  editsWhere,
  fieldsOf,
  savingEdits,
  unansweredPicks,
  useAgentEdits,
  useSavingEdits,
} from "../agent-edits";
import type { AgentEdits, AgentFields } from "../agent-edits";
import { isPick, picksOf, sendPicks } from "../agent-picks";
import type { PickKey, PickRow } from "../agent-picks";
import { useAgentAccess } from "../postgres-agents";
import { call } from "../rpc";
import { NoAnswer } from "../rpc-errors";
import { serves } from "../served";
import { agentById, getState, openDialog, toast } from "../store";
import { AgentAiField } from "./AgentAi";
import { AgentHero } from "./AgentHero";
import { lookOf } from "./AgentIdentityFields";
import { ReleaseAgent } from "./AgentTest";
import { ExportDialog, useMayExport } from "./AgentTransfer";
import { ContextMenu } from "./Dialogs";
import type { MenuItem, MenuState } from "./Dialogs";
import { message } from "./Invite";
import { ColorPicker, LookPicker } from "./LookPicker";
import { Section } from "./Pages";
import { talkTo } from "./PostgresAgents";
import { Icon } from "./ui";

const LONGEST = {
  handle: 32,
  name: AGENT_LIMITS.name,
  role: AGENT_LIMITS.role,
};

const openArchive = (agentId: string): void => {
  openDialog({ agentId, kind: "agent-archive" });
};

interface Edited {
  agent: Agent;
  edits: AgentEdits;
}

const Look = ({ agent, shown }: { agent: Agent; shown: Agent }): ReactNode => {
  const patch = (change: Partial<Agent>): void => {
    editAgent(agent, { look: lookOf({ ...shown, ...change }) });
  };
  return (
    <>
      <span className="field__label">{L("ui.pages.color")}</span>
      <ColorPicker agent={shown} patch={patch} />
      <span className="field__label">{L("ui.pages.face")}</span>
      <LookPicker agent={shown} patch={patch} pictures={false} />
    </>
  );
};

export const AgentHead = ({ agent, edits }: Edited): ReactNode => {
  const [menu, setMenu] = useState<MenuState>(null);
  const [exporting, setExporting] = useState(false);
  const mayExport = useMayExport(agent);
  const { look, ...fields } = { ...fieldsOf(agent), ...edits };
  const shown: Agent = {
    ...agent,
    handle: fields.handle,
    name: fields.name,
    role: fields.role,
    ...look,
  };
  const talk = (): void => {
    talkTo(agent.id);
  };
  const active = !agent.archived;
  // Archived by someone else with the dialog open: it doesn't come back with the agent.
  if (exporting && !mayExport) {
    setExporting(false);
  }
  const mayArchive = active && serves("archiveAgent");
  const more: MenuItem[] = [
    ...(mayExport
      ? [
          {
            icon: "doc" as const,
            label: L("ui.agentTransfer.export"),
            onClick: () => {
              setExporting(true);
            },
          },
        ]
      : []),
    ...(mayArchive
      ? [
          {
            icon: "archive" as const,
            label: L("ui.pages.archive"),
            onClick: () => {
              openArchive(agent.id);
            },
          },
        ]
      : []),
  ];
  return (
    <>
      <AgentHero
        action={
          active && (
            <>
              <ReleaseAgent agent={agent} />
              <button className="btn btn--primary" onClick={talk} type="button">
                <Icon name="bubble" size={15} /> {L("ui.agentCard.message")}
              </button>
            </>
          )
        }
        agent={shown}
        back={
          active
            ? {
                label: L("ui.pages.chatWithName", { name: agent.name }),
                onClick: talk,
              }
            : undefined
        }
        badge={
          active &&
          agent.testing === true && (
            <span className="tag">{L("ui.agentTest.badge")}</span>
          )
        }
        edits={active}
        handleError={null}
        isNew={false}
        look={<Look agent={agent} shown={shown} />}
        moreOpen={menu !== null}
        onLeave={() => {
          // Nothing is saved before the save button.
        }}
        onMore={
          mayExport || mayArchive
            ? (button) => {
                const at = button.getBoundingClientRect();
                setMenu({
                  from: button,
                  items: more,
                  x: at.right - 230,
                  y: at.bottom + 4,
                });
              }
            : undefined
        }
        onType={(field, value) => {
          const typed: Partial<AgentFields> = {
            [field]: value.slice(0, LONGEST[field]),
          };
          editAgent(agent, typed);
        }}
      />
      {menu !== null && (
        <ContextMenu
          menu={menu}
          onClose={() => {
            setMenu(null);
          }}
        />
      )}
      {exporting && (
        <ExportDialog
          agent={agent}
          onClose={() => {
            setExporting(false);
          }}
        />
      )}
    </>
  );
};

export const ArchivedNote = ({ agent }: { agent: Agent }): ReactNode => (
  <div className="archived-banner">
    <Icon name="archive" size={15} />
    <span className="grow">
      <strong>{L("ui.pages.nameIsArchived", { name: agent.name })}</strong>{" "}
      {L("ui.pages.itDoesntReplyDoesntRunRoutines")}
    </span>
    {serves("archiveAgent") && (
      <button
        className="btn btn--sm btn--primary"
        onClick={() => {
          openArchive(agent.id);
        }}
        type="button"
      >
        {L("ui.sidebar.reactivate")}
      </button>
    )}
  </div>
);

export const AgentProfile = ({ agent, edits }: Edited): ReactNode => {
  const service = useAgentAccess()?.service;
  const { ai, effort, instructions } = { ...fieldsOf(agent), ...edits };
  const { name } = agent;
  return (
    <fieldset className="member-lock" disabled={agent.archived}>
      <div className="agent-sections">
        <Section
          bare
          help={L("ui.postgresAgents.instructionsHint")}
          title={L("ui.pages.whatNameDoes", { hasName: true, name })}
        >
          <textarea
            aria-label={L("ui.postgresAgents.instructions")}
            className="instructions"
            maxLength={AGENT_LIMITS.instructions}
            onChange={(event) => {
              editAgent(agent, { instructions: event.target.value });
            }}
            placeholder={L("ui.postgresAgents.instructionsPlaceholder")}
            rows={3}
            value={instructions}
          />
          <p className="hint">{L("ui.pages.writeItAsYouWouldForANew")}</p>
          {instructions.length > RECOMMENDED_INSTRUCTION_LENGTH && (
            <p className="hint hint--warn">
              {instructionLengthNote(instructions.length)}
            </p>
          )}
        </Section>
        {service === "unavailable" && (
          <p className="hint">{L("ui.postgresAgents.serviceOffEditor")}</p>
        )}
        {serves("aiOptions") && (
          <AgentAiField
            effort={effort}
            onChange={(choice) => {
              editAgent(agent, { ai: choice });
            }}
            onEffort={(value) => {
              editAgent(agent, { effort: value });
            }}
            title={L("ui.agentPage.modelAndEffort")}
            value={ai}
          />
        )}
      </div>{" "}
    </fieldset>
  );
};

// An empty @handle keeps the one it has.
const asked = ({ handle, name, ...rest }: AgentEdits): AgentEdits => ({
  ...rest,
  ...(handle === undefined || handle.trim() === ""
    ? {}
    : { handle: handle.trim() }),
  ...(name === undefined ? {} : { name: name.trim() }),
});

// Under every tab, while something here is not saved. `rows`: what a refused
// channel or skill is called.
export const SaveEdits = ({
  agent,
  edits,
  rows,
}: Edited & { rows: PickRow[] }): ReactNode => {
  const saving = useSavingEdits(agent.id);
  const unsaved = useAgentEdits(agent.id);
  const [refused, setRefused] = useState<{ of: AgentEdits; why: string }>();
  const refuse = (why: string): void => {
    // What was typed meanwhile doesn't hide why.
    setRefused({ of: editsOf(agent.id), why });
  };
  const nameOf = (key: PickKey): string =>
    rows.find((row) => row.key === key)?.name ?? "";
  const save = async (): Promise<void> => {
    if (edits.name?.trim() === "") {
      refuse(L("ui.postgresAgents.nameNeeded"));
      return;
    }
    setRefused(undefined);
    savingEdits(agent.id, edits);
    const fields = editsWhere(edits, (field) => !isPick(field));
    let saved: Agent | undefined;
    try {
      if (Object.keys(fields).length > 0) {
        saved = await call("updateAgent", { id: agent.id, ...asked(fields) });
      }
    } catch (error) {
      if (error instanceof NoAnswer) {
        editsUnanswered(agent, edits);
      } else {
        editsRefused(agent, edits);
      }
      refuse(message(error));
      return;
    }
    const picks = picksOf(edits);
    const { done, failed, lost } = await sendPicks(
      agent.id,
      picks,
      unansweredPicks(agent.id)
    );
    if (lost === undefined) {
      const now = saved ?? agentById(getState(), agent.id) ?? agent;
      editsSaved(now, edits, { ...fields, ...done });
    } else {
      editsUnanswered(agent, edits, { ...fields, ...done }, lost);
    }
    if (failed.length > 0) {
      refuse(
        failed
          .map(({ error, key }) => `${nameOf(key)}: ${message(error)}`)
          .join(" ")
      );
    } else if (
      // Not while something of it was changed again, or never left.
      !Object.keys(edits).some((field) =>
        Object.hasOwn(editsOf(agent.id), field)
      )
    ) {
      toast(L("ui.pages.saved"), undefined, "ok");
    }
  };
  const none = Object.keys(edits).length === 0;
  const why = refused?.of === unsaved ? refused.why : undefined;
  if (refused !== undefined && why === undefined) {
    // Gone for good, or it would be back with nothing left to save.
    setRefused(undefined);
  }
  // A refusal stays to be read when what it refused left the page meanwhile.
  if (none && why === undefined) {
    return null;
  }
  return (
    <div className="agent-page__save">
      {why === undefined ? (
        <span className="grow" role="status">
          {L("ui.agentPage.unsaved")}
        </span>
      ) : (
        <span className="field__error grow" role="alert">
          {why}
        </span>
      )}
      <button
        className="btn btn--ghost btn--sm"
        disabled={saving}
        onClick={() => {
          setRefused(undefined);
          discardEdits(agent.id);
        }}
        type="button"
      >
        {L("ui.teams.discard")}
      </button>
      <button
        className="btn btn--primary btn--sm"
        disabled={saving || none}
        onClick={() => {
          void save();
        }}
        type="button"
      >
        {L(saving ? "ui.pages.saving" : "ui.dialogs.save")}
      </button>
    </div>
  );
};
