// What a new agent does, the second step of making one (NewAgent.tsx). It starts
// from a sentence an AI service makes a draft of, from a template or from a
// blank page, and the text is the person's to edit in every case.
import { useState } from "react";
import type { ReactNode } from "react";

import { DRAFT_JOB } from "../../../shared/agent-draft";
import type { DraftAccess } from "../../../shared/agent-draft";
import { AGENT_TEMPLATES, jobFrom } from "../../../shared/agent-templates";
import type {
  AgentJob,
  AgentTemplateId,
} from "../../../shared/agent-templates";
import { AGENT_LIMITS } from "../../../shared/agents";
import type { AiChoice } from "../../../shared/ai-providers";
import {
  instructionLengthNote,
  RECOMMENDED_INSTRUCTION_LENGTH,
} from "../../../shared/instructions";
import { L } from "../../../shared/lang";
import { call } from "../rpc";
import { AgentRoleField } from "./AgentIdentityFields";
import { message } from "./Invite";

type Start = "described" | AgentTemplateId;

// The job in the person's own words, and what came of it so far.
interface Described {
  access: DraftAccess[];
  error: string | null;
  // The draft just arrived, and nothing was written over the description since.
  fresh: boolean;
  text: string;
}

interface Work {
  described: Described;
  describe: (text: string) => void;
  draft: (ai?: AiChoice | null) => Promise<void>;
  drafting: boolean;
  drafts: boolean;
  job: AgentJob;
  setJob: (job: AgentJob) => void;
  setStart: (start: Start) => void;
  start: Start;
  // Started from a description that has no draft yet.
  undrafted: boolean;
  // Nothing to send yet: the draft is being written, or there is too little to
  // make one of.
  waits: boolean;
  // The draft on screen is being written.
  writing: boolean;
}

// `available`: an AI service can write a draft.
export const useJob = (available: boolean): Work => {
  const [start, setStart] = useState<Start>(available ? "described" : "blank");
  // What was typed over each start stays with it, so trying another one never
  // costs the text. "described" has none until its draft arrives.
  const [typed, setTyped] = useState<Partial<Record<Start, AgentJob>>>({});
  const [described, setDescribed] = useState<Described>({
    access: [],
    error: null,
    fresh: false,
    text: "",
  });
  const [drafting, setDrafting] = useState(false);

  const undrafted = start === "described" && typed.described === undefined;
  const writing = start === "described" && drafting;
  const brief = described.text.trim().length < DRAFT_JOB.min;
  return {
    describe: (text) => {
      setDescribed((was) => ({ ...was, error: null, fresh: false, text }));
    },
    described,
    draft: async (ai) => {
      if (drafting) {
        return;
      }
      setDrafting(true);
      setDescribed((was) => ({ ...was, error: null, fresh: false }));
      try {
        const { access, ...job } = await call("draftAgent", {
          job: described.text.trim(),
          ...(ai ? { ai } : {}),
        });
        setTyped((was) => ({ ...was, described: job }));
        setDescribed((was) => ({ ...was, access, fresh: true }));
      } catch (error_) {
        const error = message(error_);
        setDescribed((was) => ({ ...was, error }));
      }
      setDrafting(false);
    },
    drafting,
    // In use, it outlives the service: taking it away would hide what was typed
    // there. A draft asked for meanwhile is refused with the reason.
    drafts:
      available ||
      start === "described" ||
      described.text !== "" ||
      typed.described !== undefined,
    job: typed[start] ?? jobFrom(start === "described" ? "blank" : start),
    setJob: (job) => {
      setTyped((was) => ({ ...was, [start]: job }));
    },
    setStart,
    start,
    undrafted,
    waits: writing || (undrafted && brief),
    writing,
  };
};

const Starts = ({
  onStart,
  work: { drafts, start },
}: {
  onStart: (start: Start) => void;
  work: Work;
}): ReactNode => {
  const starts: { id: Start; label: string }[] = [
    ...(drafts
      ? [{ id: "described", label: "ui.newAgent.describe" } as const]
      : []),
    ...AGENT_TEMPLATES,
  ];
  return (
    <div aria-label={L("ui.newAgent.startFrom")} className="field" role="group">
      <span className="field__label">{L("ui.newAgent.startFrom")}</span>
      <div className="new-agent__templates">
        {starts.map(({ id, label }) => (
          <button
            aria-pressed={id === start}
            className={`btn btn--sm ${id === start ? "btn--primary" : ""}`}
            key={id}
            onClick={() => {
              onStart(id);
            }}
            type="button"
          >
            {L(label)}
          </button>
        ))}
      </div>
    </div>
  );
};

const DescribeField = ({
  ai,
  onChange,
  saving,
  work: { describe, described, draft, drafting, undrafted },
}: {
  ai?: AiChoice | null;
  onChange: () => void;
  saving: boolean;
  work: Work;
}): ReactNode => (
  <>
    <label className="field">
      <span className="field__label">{L("ui.newAgent.describeLabel")}</span>
      <textarea
        autoFocus={undrafted}
        className="new-agent__describe"
        disabled={drafting}
        maxLength={DRAFT_JOB.max}
        onChange={(event) => {
          describe(event.target.value);
        }}
        placeholder={L("ui.newAgent.describePlaceholder")}
        rows={undrafted ? 3 : 2}
        value={described.text}
      />
      {undrafted && (
        <span className="hint">{L("ui.newAgent.describeHint")}</span>
      )}
    </label>
    <span className="sr-only" role="status">
      {drafting && L("ui.newAgent.drafting")}
      {!drafting && described.fresh && L("ui.newAgent.drafted")}
    </span>
    {described.error !== null && (
      <p className="field__error" role="alert">
        {described.error}
      </p>
    )}
    {!undrafted && (
      <div className="new-agent__redraft">
        <button
          className="btn btn--sm"
          // Still focusable while it writes, or the keyboard would lose its place.
          aria-disabled={drafting}
          disabled={saving || described.text.trim().length < DRAFT_JOB.min}
          onClick={() => {
            onChange();
            void draft(ai);
          }}
          type="button"
        >
          {L(drafting ? "ui.newAgent.drafting" : "ui.newAgent.redraft")}
        </button>
        <span className="hint">{L("ui.newAgent.redraftHint")}</span>
      </div>
    )}
  </>
);

const JobFields = ({
  disabled,
  job,
  onJob,
}: {
  disabled: boolean;
  job: AgentJob;
  onJob: (job: AgentJob) => void;
}): ReactNode => (
  <fieldset className="new-agent__job" disabled={disabled}>
    <label className="field">
      <span className="field__label">{L("ui.newAgent.whatItDoes")}</span>
      <textarea
        autoFocus
        maxLength={AGENT_LIMITS.instructions}
        onChange={(event) => {
          onJob({ ...job, instructions: event.target.value });
        }}
        placeholder={L("ui.postgresAgents.instructionsPlaceholder")}
        rows={6}
        value={job.instructions}
      />
      <span className="hint">{L("ui.postgresAgents.instructionsHint")}</span>
      {job.instructions.length > RECOMMENDED_INSTRUCTION_LENGTH && (
        <span className="hint hint--warn">
          {instructionLengthNote(job.instructions.length)}
        </span>
      )}
    </label>
    <AgentRoleField
      onChange={(role) => {
        onJob({ ...job, role });
      }}
      value={job.role}
    />
  </fieldset>
);

const ACCESS: Record<DraftAccess["kind"], string> = {
  connectors: "ui.newAgent.access.connectors",
  documents: "ui.newAgent.access.documents",
  wiki: "ui.newAgent.access.wiki",
};

const AccessNeeded = ({ access }: { access: DraftAccess[] }): ReactNode =>
  access.length > 0 && (
    <div className="field new-agent__access">
      <span className="field__label">{L("ui.newAgent.access")}</span>
      <ul>
        {access.map(({ kind, what }) => (
          <li key={`${kind} ${what}`}>
            <strong>{L(ACCESS[kind])}:</strong> {what}
          </li>
        ))}
      </ul>
    </div>
  );

// `ai`: the provider the agent is to answer through, which writes the draft too.
export const JobStep = ({
  ai,
  onChange,
  saving,
  work,
}: {
  ai?: AiChoice | null;
  onChange: () => void;
  saving: boolean;
  work: Work;
}): ReactNode => {
  const { described, drafting, job, setJob, setStart, start, undrafted } = work;
  const fromText = start === "described";
  return (
    <>
      <Starts
        onStart={(id) => {
          setStart(id);
          onChange();
        }}
        work={work}
      />
      {fromText && (
        <DescribeField
          ai={ai}
          onChange={onChange}
          saving={saving}
          work={work}
        />
      )}
      {fromText && !undrafted && <AccessNeeded access={described.access} />}
      {!undrafted && (
        <JobFields
          disabled={fromText && drafting}
          job={job}
          key={start}
          onJob={(value) => {
            setJob(value);
            onChange();
          }}
        />
      )}
    </>
  );
};
