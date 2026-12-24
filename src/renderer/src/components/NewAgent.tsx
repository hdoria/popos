// Making an agent on PostgreSQL, in two steps: who it is (name and look), then
// what it does (a draft an AI service writes from a sentence, a template or a
// blank page, with the technical choices folded).
// Nothing reaches the server before the last button, which opens the agent's
// conversation. Editing one is AgentEditor (PostgresAgents.tsx).
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { restricted } from "../../../shared/access";
import { AGENT_LIMITS, HANDLE, handleFrom } from "../../../shared/agents";
import type { AgentLook } from "../../../shared/agents";
import type { AiChoice } from "../../../shared/ai-providers";
import type { AgentEffort } from "../../../shared/effort";
import { L } from "../../../shared/lang";
import { cleanName } from "../../../shared/names";
import { useAgentAccess } from "../postgres-agents";
import { isRepeat } from "../repeat-click";
import { call } from "../rpc";
import { Refused } from "../rpc-errors";
import { serves } from "../served";
import {
  getState,
  navigate,
  openDm,
  toast,
  useStore,
  youPerson,
} from "../store";
import { AgentAiField } from "./AgentAi";
import { lookOf, newLook } from "./AgentIdentityFields";
import { Failure, ImportAgentsDialog, PickAgentFile } from "./AgentTransfer";
import type { AgentFilePicked } from "./AgentTransfer";
import { message } from "./Invite";
import { ColorPicker, LookPicker } from "./LookPicker";
import { Modal } from "./Modal";
import { JobStep, useJob } from "./NewAgentJob";
import { AgentAvatar } from "./ui";

import "../postgres-agents.css";

// `handle` unset or blank: made from the name, here as on the server.
interface Who {
  handle?: string;
  look: AgentLook;
  name: string;
}

// The handle's field takes the focus when it opens. Once the step was left, the
// name takes it again.
type HandleState = "closed" | "opened" | "kept";

interface Options {
  ai?: AiChoice | null;
  effort?: AgentEffort;
  wiki: boolean;
}

const typedHandle = ({ handle = "" }: Who): string =>
  handle.trim().replace(/^@/u, "").toLowerCase();
const handleOf = (who: Who): string =>
  typedHandle(who) || handleFrom(cleanName(who.name));

// Its conversation, or its page for whoever manages agents and may not write to
// one. Neither, if the person went elsewhere meanwhile. Whoever sees only some
// agents may not see this one yet, and hears that it was made.
const meet = async (id: string, name: string): Promise<void> => {
  const from = getState().view;
  try {
    await openDm(id);
  } catch {
    if (!getState().agents.some((a) => a.id === id)) {
      toast(L("ui.newAgent.madeUnseen", { name }));
    } else if (getState().view === from) {
      navigate({ id, kind: "agent" });
    }
  }
};

const Preview = ({ role, who }: { role: string; who: Who }): ReactNode => {
  const name = who.name.trim();
  const handle = handleOf(who);
  return (
    <aside aria-hidden className="new-agent__preview">
      <AgentAvatar agent={{ name: name || "?", ...who.look }} size={88} />
      <strong>{name || L("ui.postgresAgents.newTitle")}</strong>
      {role.trim() !== "" && <span>{role}</span>}
      {handle !== "" && <span className="muted small">@{handle}</span>}
    </aside>
  );
};

const HandleField = ({
  field,
  invalid,
  onChange,
  onOpen,
  who,
}: {
  field: HandleState;
  invalid: boolean;
  onChange: (who: Who) => void;
  onOpen: () => void;
  who: Who;
}): ReactNode => {
  const handle = handleOf(who);
  if (field === "closed") {
    return handle === "" ? null : (
      <p className="hint new-agent__handle">
        <span>{L("ui.newAgent.callIt", { handle })}</span>
        <button className="text-btn" onClick={onOpen} type="button">
          {L("ui.newAgent.changeHandle")}
        </button>
      </p>
    );
  }
  return (
    <label className="field">
      <span className="field__label">{L("ui.postgresAgents.handle")}</span>
      <span className="row row--center modal__input">
        <span className="muted">@</span>
        <input
          aria-invalid={invalid}
          autoFocus={field === "opened"}
          className="grow"
          maxLength={32}
          onChange={(event) => {
            onChange({ ...who, handle: event.target.value });
          }}
          placeholder={handleFrom(cleanName(who.name))}
          value={who.handle ?? handle}
        />
      </span>
      <span className="hint">{L("ui.postgresAgents.handleHint")}</span>
    </label>
  );
};

const WhoStep = ({
  onChange,
  who,
  ...handle
}: {
  field: HandleState;
  invalid: boolean;
  onChange: (who: Who) => void;
  onOpen: () => void;
  who: Who;
}): ReactNode => {
  const face = { name: who.name.trim() || "?", ...who.look };
  const patch = (change: Partial<AgentLook>): void => {
    onChange({ ...who, look: lookOf({ ...who.look, ...change }) });
  };
  return (
    <>
      <label className="field">
        <span className="field__label">{L("ui.postgresAgents.name")}</span>
        <input
          autoFocus
          maxLength={AGENT_LIMITS.name}
          onChange={(event) => {
            onChange({ ...who, name: event.target.value });
          }}
          value={who.name}
        />
      </label>
      <HandleField onChange={onChange} who={who} {...handle} />
      <div className="field">
        <span className="field__label">{L("ui.pages.color")}</span>
        <ColorPicker agent={face} patch={patch} />
      </div>
      <div className="field">
        <span className="field__label">{L("ui.pages.face")}</span>
        <LookPicker agent={face} patch={patch} pictures={false} />
      </div>
    </>
  );
};

// Whether it is made in test, and what changes that. Off for whoever is here
// alone, with no one to keep it from, and for whoever sees only some agents:
// no one could show them this one before its release.
interface TestChoice {
  offered: boolean;
  onChange: (testing: boolean) => void;
  // What createAgent gets: a server without the choice is told nothing of it.
  params: { testing?: true };
  testing: boolean;
}

const useTestFirst = (): TestChoice => {
  const offered =
    useStore((s) => s.people.length > 1 && !restricted(youPerson(s))) &&
    serves("releaseAgent");
  const [testing, setTesting] = useState(true);
  return {
    offered,
    onChange: setTesting,
    params: offered && testing ? { testing: true } : {},
    testing,
  };
};

const TestFirst = ({ offered, onChange, testing }: TestChoice): ReactNode =>
  offered && (
    <label className="new-agent__test">
      <input
        checked={testing}
        onChange={(event) => {
          onChange(event.target.checked);
        }}
        type="checkbox"
      />
      <span>
        {L("ui.agentTest.testFirst")}
        <span className="hint">{L("ui.agentTest.testFirstHint")}</span>
      </span>
    </label>
  );

// Folded, until the model it would answer through leaves someone without an answer.
const MoreOptions = ({
  onChange,
  onOpen,
  open,
  options,
}: {
  onChange: (change: Partial<Options>) => void;
  onOpen: (open: boolean) => void;
  open: boolean;
  options: Options;
}): ReactNode => {
  const unfold = useCallback(() => {
    onOpen(true);
  }, [onOpen]);
  return (
    <details
      className="new-agent__more"
      onToggle={(event) => {
        onOpen(event.currentTarget.open);
      }}
      open={open}
    >
      <summary>{L("ui.newAgent.more")}</summary>
      <label className="row">
        <input
          checked={options.wiki}
          onChange={(event) => {
            onChange({ wiki: event.target.checked });
          }}
          type="checkbox"
        />
        {L("ui.postgresAgents.readWiki")}
      </label>
      {serves("aiOptions") && (
        <AgentAiField
          effort={options.effort ?? "low"}
          onChange={(ai) => {
            onChange({ ai });
          }}
          onEffort={(effort) => {
            onChange({ effort });
          }}
          onAttention={unfold}
          value={options.ai ?? null}
        />
      )}
    </details>
  );
};

export const NewAgentDialog = ({
  onClose,
}: {
  onClose: () => void;
}): ReactNode => {
  const access = useAgentAccess();
  const agents = useStore((s) => s.agents);
  const [step, setStep] = useState<"who" | "job">("who");
  const [who, setWho] = useState<Who>(() => ({ look: newLook(), name: "" }));
  const [options, setOptions] = useState<Options>({ wiki: false });
  const work = useJob(access?.service === "available" && serves("draftAgent"));
  const [handleField, setHandleField] = useState<HandleState>("closed");
  const [moreOpen, setMoreOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<AgentFilePicked | null>(null);
  const [saving, setSaving] = useState(false);
  const test = useTestFirst();
  const sent = useRef(false);
  const shown = useRef(true);
  const manages = access?.manage === true;
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  useEffect(() => {
    if (!manages) {
      onClose();
    }
  }, [manages, onClose]);
  if (!manages) {
    return null;
  }
  if (file !== null) {
    return (
      <ImportAgentsDialog
        onBack={() => {
          setFile(null);
        }}
        onClose={onClose}
        onMade={([first]) => {
          if (first !== undefined) {
            void meet(first.id, first.name);
          }
          onClose();
        }}
        picked={file}
      />
    );
  }

  const { job } = work;
  const named = cleanName(who.name) !== "";

  const advance = (): void => {
    const handle = handleOf(who);
    if (!HANDLE.test(handle)) {
      setHandleField("opened");
      setError(L("ui.newAgent.badHandle"));
    } else if (agents.some((a) => a.handle.toLowerCase() === handle)) {
      setHandleField("opened");
      setError(L("ui.newAgent.takenHandle", { handle }));
    } else {
      setError(null);
      setHandleField(handleField === "closed" ? "closed" : "kept");
      setStep("job");
    }
  };

  const create = async (): Promise<void> => {
    if (sent.current) {
      return;
    }
    sent.current = true;
    setSaving(true);
    setError(null);
    const { ai, effort, wiki } = options;
    try {
      const { id } = await call("createAgent", {
        instructions: job.instructions,
        look: who.look,
        name: who.name.trim(),
        ...(typedHandle(who) === "" ? {} : { handle: typedHandle(who) }),
        ...(job.role.trim() === "" ? {} : { role: job.role }),
        ...(wiki ? { wiki: "read" as const } : {}),
        ...(ai === undefined ? {} : { ai }),
        ...(effort === undefined ? {} : { effort }),
        ...test.params,
      });
      // Closed meanwhile: the agent is made, and the person stays where they are.
      if (shown.current) {
        void meet(id, who.name.trim());
        onClose();
      }
    } catch (error_) {
      sent.current = false;
      setSaving(false);
      setError(message(error_));
      if (error_ instanceof Refused && error_.code === "name-taken") {
        setStep("who");
      }
    }
  };

  const drafts = step === "job" && work.undrafted;
  const writes = step === "job" && work.writing;
  let mainLabel = "ui.postgresAgents.create";
  if (step === "who") {
    mainLabel = "ui.newAgent.continue";
  } else if (drafts) {
    mainLabel = work.drafting ? "ui.newAgent.drafting" : "ui.newAgent.draft";
  }

  return (
    <Modal
      className="agent-editor new-agent"
      onClose={onClose}
      title={L("ui.postgresAgents.newTitle")}
    >
      <form
        className="new-agent__form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!named || (step === "job" && work.waits)) {
            return;
          }
          if (step === "who") {
            advance();
          } else if (drafts) {
            void work.draft(options.ai);
          } else {
            void create();
          }
        }}
      >
        <p aria-live="polite" className="muted small new-agent__step">
          {L(step === "who" ? "ui.newAgent.stepWho" : "ui.newAgent.stepJob")}
        </p>
        <div className="new-agent__body">
          <div className="new-agent__fields" key={step}>
            {step === "who" ? (
              <>
                <PickAgentFile onPicked={setFile} />
                <WhoStep
                  field={handleField}
                  invalid={error !== null}
                  onChange={(value) => {
                    setWho(value);
                    setError(null);
                  }}
                  onOpen={() => {
                    setHandleField("opened");
                  }}
                  who={who}
                />
              </>
            ) : (
              <>
                <JobStep
                  ai={options.ai}
                  onChange={() => {
                    setError(null);
                  }}
                  saving={saving}
                  work={work}
                />
                <TestFirst {...test} />
                <MoreOptions
                  onChange={(change) => {
                    setOptions({ ...options, ...change });
                    setError(null);
                  }}
                  onOpen={setMoreOpen}
                  open={moreOpen}
                  options={options}
                />
              </>
            )}
          </div>
          <Preview role={step === "who" ? "" : job.role} who={who} />
        </div>
        <Failure error={error} />
        {access.service === "unavailable" && (
          <p className="hint">{L("ui.postgresAgents.serviceOffEditor")}</p>
        )}
        <footer className="modal__foot">
          <span className="grow" />
          <button
            className="btn btn--ghost btn--sm"
            disabled={saving}
            onClick={(event) => {
              if (isRepeat(event)) {
                return;
              }
              if (step === "who") {
                onClose();
              } else {
                setError(null);
                setStep("who");
              }
            }}
            type="button"
          >
            {L(step === "who" ? "ui.dialogs.cancel" : "ui.newAgent.back")}
          </button>
          <button
            className="btn btn--primary btn--sm"
            // Focusable while a draft is written: what it does then is nothing.
            aria-disabled={writes}
            disabled={
              saving || !named || (step === "job" && work.waits && !writes)
            }
            onClick={(event) => {
              if (isRepeat(event)) {
                event.preventDefault();
              }
            }}
            type="submit"
          >
            {L(mainLabel)}
          </button>
        </footer>
      </form>
    </Modal>
  );
};
