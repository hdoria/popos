// Agents in a file, on PostgreSQL (docs/agent-transfer.md): taken out from an
// agent's page, with what to look at before sharing it, and brought in from the
// new agent's window, which shows all a file would make before it makes any.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { AGENT_FILE } from "../../../shared/agent-transfer";
import type {
  AgentFileExport,
  AgentFileFinding,
  AgentFileImport,
  AgentFileLeft,
  AgentFilePreview,
} from "../../../shared/agent-transfer";
import { L } from "../../../shared/lang";
import type { Agent } from "../../../shared/types";
import { useAgentAccess } from "../postgres-agents";
import { isRepeat } from "../repeat-click";
import { call } from "../rpc";
import { serves } from "../served";
import { toast, useStore } from "../store";
import { effortName } from "./AgentEffort";
import { message } from "./Invite";
import { Modal } from "./Modal";
import { AgentAvatar } from "./ui";

import "../postgres-agents.css";

// Whether the window is still open when an answer comes.
const useShown = (): { current: boolean } => {
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  return shown;
};

export const Failure = ({ error }: { error: string | null }): ReactNode =>
  error !== null && (
    <p className="field__error" role="alert">
      {error}
    </p>
  );

// ---------- Out ----------

const save = (text: string, handles: string[]): void => {
  const [only = ""] = handles.length === 1 ? handles : [];
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/json" })
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = only === "" ? "agents.json" : `agent-${only}.json`;
  link.click();
  URL.revokeObjectURL(url);
};

const Choice = ({
  agents,
  chosen,
  onChange,
}: {
  agents: Agent[];
  chosen: ReadonlySet<string>;
  onChange: (chosen: ReadonlySet<string>) => void;
}): ReactNode => (
  <>
    <p>{L("ui.agentTransfer.exportLead")}</p>
    <fieldset className="agent-transfer__choice">
      <legend className="field__label">{L("ui.agentTransfer.also")}</legend>
      {agents.map((agent) => (
        <label key={agent.id}>
          <input
            checked={chosen.has(agent.id)}
            onChange={(event) => {
              const next = new Set(chosen);
              if (event.target.checked) {
                next.add(agent.id);
              } else {
                next.delete(agent.id);
              }
              onChange(next);
            }}
            type="checkbox"
          />
          <AgentAvatar agent={agent} size={22} />
          <span>{agent.name}</span>
        </label>
      ))}
    </fieldset>
    <p className="hint">{L("ui.agentTransfer.goes")}</p>
    <p className="hint">{L("ui.agentTransfer.stays")}</p>
  </>
);

const FOUND: Record<AgentFileFinding["kind"], string> = {
  email: "ui.agentTransfer.found.email",
  link: "ui.agentTransfer.found.link",
  number: "ui.agentTransfer.found.number",
  person: "ui.agentTransfer.found.person",
  secret: "ui.agentTransfer.found.secret",
};

const Findings = ({ findings }: { findings: AgentFileFinding[] }): ReactNode =>
  findings.length > 0 && (
    <section className="note">
      <strong>{L("ui.agentTransfer.found")}</strong>
      <ul className="agent-transfer__list">
        {findings.map(({ kind, text, where }) => (
          <li key={`${kind} ${where} ${text}`}>
            {L(FOUND[kind])} · {where}: <code>{text}</code>
          </li>
        ))}
      </ul>
    </section>
  );

const Ready = ({ file }: { file: AgentFileExport }): ReactNode => (
  <>
    <p role="status">
      {L("ui.agentTransfer.ready", {
        agents: file.agents.length,
        skills: file.skills.length,
      })}
    </p>
    <p>{L("ui.agentTransfer.reread")}</p>
    <Findings findings={file.findings} />
    <details className="agent-transfer__text">
      <summary>{L("ui.agentTransfer.seeFile")}</summary>
      <pre>{file.text}</pre>
    </details>
  </>
);

const ExportDialog = ({
  agent,
  onClose,
}: {
  agent: Agent;
  onClose: () => void;
}): ReactNode => {
  const agents = useStore((s) => s.agents);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(
    () => new Set([agent.id])
  );
  const [file, setFile] = useState<AgentFileExport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = useShown();
  const there = agents.filter((a) => !a.archived && a.deleted !== true);
  const going = there.filter((a) => chosen.has(a.id));

  const prepare = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const made = await call("exportAgents", {
        agentIds: going.map(({ id }) => id),
      });
      if (shown.current) {
        setFile(made);
      }
    } catch (error_) {
      setError(message(error_));
    }
    setBusy(false);
  };

  return (
    <Modal
      className="agent-editor agent-transfer"
      onClose={onClose}
      title={L("ui.agentTransfer.exportTitle")}
    >
      <div className="agent-transfer__body">
        {file === null ? (
          <Choice agents={there} chosen={chosen} onChange={setChosen} />
        ) : (
          <Ready file={file} />
        )}
      </div>
      <Failure error={error} />
      <footer className="modal__foot">
        <span className="grow" />
        <button
          className="btn btn--ghost btn--sm"
          onClick={(event) => {
            if (isRepeat(event)) {
              return;
            }
            if (file === null) {
              onClose();
            } else {
              setFile(null);
            }
          }}
          type="button"
        >
          {L(file === null ? "ui.dialogs.cancel" : "ui.newAgent.back")}
        </button>
        {file === null ? (
          <button
            className="btn btn--primary btn--sm"
            disabled={
              busy || going.length === 0 || going.length > AGENT_FILE.agents
            }
            onClick={() => {
              void prepare();
            }}
            type="button"
          >
            {L(
              busy ? "ui.agentTransfer.preparing" : "ui.agentTransfer.prepare"
            )}
          </button>
        ) : (
          <button
            className="btn btn--primary btn--sm"
            onClick={(event) => {
              if (isRepeat(event)) {
                return;
              }
              save(
                file.text,
                going.map(({ handle }) => handle)
              );
              onClose();
            }}
            type="button"
          >
            {L("ui.agentTransfer.download")}
          </button>
        )}
      </footer>
    </Modal>
  );
};

export const ExportAgent = ({ agent }: { agent: Agent }): ReactNode => {
  const manages = useAgentAccess()?.manage === true;
  const [open, setOpen] = useState(false);
  return (
    manages &&
    !agent.archived &&
    serves("exportAgents") && (
      <>
        <button
          className="btn btn--sm"
          onClick={() => {
            setOpen(true);
          }}
          type="button"
        >
          {L("ui.agentTransfer.export")}
        </button>
        {open && (
          <ExportDialog
            agent={agent}
            onClose={() => {
              setOpen(false);
            }}
          />
        )}
      </>
    )
  );
};

// ---------- In ----------

export interface AgentFilePicked {
  preview: AgentFilePreview;
  text: string;
}

export const PickAgentFile = ({
  onPicked,
}: {
  onPicked: (picked: AgentFilePicked) => void;
}): ReactNode => {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = useShown();
  if (!serves("importAgentFile")) {
    return null;
  }
  const read = async (file: File): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      // A character is one byte at least: this one is too long whatever it says.
      const text = file.size > AGENT_FILE.text * 4 ? null : await file.text();
      if (text === null || text.length > AGENT_FILE.text) {
        setError(L("shared.agentTransfer.tooLong"));
      } else {
        const preview = await call("previewAgentFile", { text });
        if (shown.current) {
          onPicked({ preview, text });
        }
      }
    } catch (error_) {
      setError(message(error_));
    }
    setBusy(false);
  };
  return (
    <div className="agent-transfer__pick">
      <input
        accept=".json,.md"
        hidden
        onChange={(event) => {
          const [file] = event.target.files ?? [];
          event.target.value = "";
          if (file !== undefined) {
            void read(file);
          }
        }}
        ref={input}
        type="file"
      />
      <button
        className="text-btn"
        disabled={busy}
        onClick={() => {
          input.current?.click();
        }}
        type="button"
      >
        {L(busy ? "ui.agentTransfer.reading" : "ui.agentTransfer.import")}
      </button>
      <Failure error={error} />
    </div>
  );
};

const LEFT: Record<AgentFileLeft, string> = {
  access: "ui.agentTransfer.left.access",
  channels: "ui.agentTransfer.left.channels",
  models: "ui.agentTransfer.left.models",
  routines: "ui.agentTransfer.left.routines",
  skills: "ui.agentTransfer.left.skills",
  structure: "ui.agentTransfer.left.structure",
};

const Entering = ({ preview }: { preview: AgentFilePreview }): ReactNode => (
  <>
    <p>{L("ui.agentTransfer.importLead")}</p>
    <p className="hint">{L("ui.agentTransfer.inTest")}</p>
    <ul className="agent-transfer__entering">
      {preview.agents.map((agent) => (
        <li key={agent.handle}>
          <AgentAvatar agent={{ name: agent.name, ...agent.look }} size={32} />
          <div>
            <strong>{agent.name}</strong>{" "}
            <span className="muted small">
              @{agent.handle}
              {agent.role !== "" && ` · ${agent.role}`}
            </span>
            {agent.was !== undefined && (
              <span className="hint">
                {L("ui.agentTransfer.wasAgent", { was: agent.was })}
              </span>
            )}
            <span className="hint">
              {L("ui.agentEffort.label")}: {effortName(agent.effort)}
            </span>
            {agent.skills.length > 0 && (
              <span className="hint">
                {L("ui.agentTransfer.uses", { names: agent.skills.join(", ") })}
              </span>
            )}
            {agent.instructions === "" ? (
              <span className="hint">
                {L("ui.agentTransfer.noInstructions")}
              </span>
            ) : (
              <details className="agent-transfer__text" open>
                <summary>{L("ui.postgresAgents.instructions")}</summary>
                <pre>{agent.instructions}</pre>
              </details>
            )}
          </div>
        </li>
      ))}
    </ul>
    {preview.skills.length > 0 && (
      <section>
        <h3 className="field__label">{L("ui.agentTransfer.skills")}</h3>
        {preview.skills.map((skill) => (
          <details className="agent-transfer__text" key={skill.name}>
            <summary>{skill.name}</summary>
            {skill.was !== undefined && (
              <p className="hint">
                {L("ui.agentTransfer.was", { was: skill.was })}
              </p>
            )}
            <p className="small">{skill.description}</p>
            <pre>{skill.body}</pre>
          </details>
        ))}
      </section>
    )}
    {preview.left.length > 0 && (
      <section className="note">
        <strong>{L("ui.agentTransfer.left")}</strong>
        <ul className="agent-transfer__list">
          {preview.left.map((what) => (
            <li key={what}>{L(LEFT[what])}</li>
          ))}
        </ul>
      </section>
    )}
  </>
);

export const ImportAgentsDialog = ({
  onBack,
  onClose,
  onMade,
  picked,
}: {
  onBack: () => void;
  onClose: () => void;
  // Not called when the window closed before the answer: the person stays where
  // they are.
  onMade: (made: AgentFileImport["agents"]) => void;
  picked: AgentFilePicked;
}): ReactNode => {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const sent = useRef(false);
  const shown = useShown();
  const { preview, text } = picked;

  const bring = async (): Promise<void> => {
    if (sent.current) {
      return;
    }
    sent.current = true;
    setSaving(true);
    setError(null);
    try {
      const made = await call("importAgentFile", { text });
      toast(
        L("ui.agentTransfer.imported", { n: made.agents.length }),
        undefined,
        "ok"
      );
      if (shown.current) {
        onMade(made.agents);
      }
    } catch (error_) {
      sent.current = false;
      setSaving(false);
      setError(message(error_));
    }
  };

  return (
    <Modal
      className="agent-editor agent-transfer"
      onClose={onClose}
      title={L("ui.agentTransfer.importTitle")}
    >
      <div className="agent-transfer__body">
        <Entering preview={preview} />
      </div>
      <Failure error={error} />
      <footer className="modal__foot">
        <span className="grow" />
        <button
          className="btn btn--ghost btn--sm"
          disabled={saving}
          onClick={onBack}
          type="button"
        >
          {L("ui.newAgent.back")}
        </button>
        <button
          className="btn btn--primary btn--sm"
          disabled={saving}
          onClick={() => {
            void bring();
          }}
          type="button"
        >
          {saving
            ? L("ui.agentTransfer.importing")
            : L("ui.agentTransfer.confirm", { n: preview.agents.length })}
        </button>
      </footer>
    </Modal>
  );
};
