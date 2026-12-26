// What agents keep of the conversations this person reads
// (src/core/postgres/agent-memories.ts), on the Memory page and on an agent's
// own. The server says which ones and who may change each. Everyone who reads
// the conversation reads its memories: nothing an agent goes by there is
// hidden from them.
import { useCallback, useState } from "react";
import type { ReactNode } from "react";

import { AGENT_MEMORY_LIMITS } from "../../../shared/agent-memories";
import type { AgentMemoryView } from "../../../shared/agent-memories";
import { L, locale } from "../../../shared/lang";
import { call } from "../rpc";
import { serves } from "../served";
import { agentById, navigate, personName, toast, useStore } from "../store";
import { Answered, OneVoice, useAnswer } from "./agent-answer";
import { message } from "./Invite";
import { ago } from "./ui";

import "../postgres-agents.css";

const Where = ({ memory }: { memory: AgentMemoryView }): ReactNode => {
  const channel = useStore((s) =>
    s.conversations.find((c) => c.id === memory.conversationId)
  );
  const agent = useStore((s) => agentById(s, memory.agentId)?.name);
  if (channel === undefined) {
    return null;
  }
  const place =
    channel.kind === "dm"
      ? L("ui.agentMemories.inDm", { agent: agent ?? L("ui.pages.agent") })
      : L("ui.agentMemories.inChannel", { name: channel.name });
  return (
    <button
      className="text-btn"
      onClick={() => {
        navigate({ id: channel.id, kind: "conversation" });
      }}
      type="button"
    >
      {place}
    </button>
  );
};

const Origin = ({
  memory,
  named,
}: {
  memory: AgentMemoryView;
  named: boolean;
}): ReactNode => {
  const agent = useStore((s) => agentById(s, memory.agentId)?.name);
  const who = useStore((s) => personName(s, memory.editedBy ?? memory.keptBy));
  const at = memory.editedAt ?? memory.keptAt;
  return (
    <span className="muted small agent-memory__origin">
      {named && agent !== undefined && <strong>{agent}</strong>}
      <Where memory={memory} />
      <span>
        {L(
          memory.editedBy === undefined
            ? "ui.agentMemories.keptBy"
            : "ui.agentMemories.editedBy",
          { who }
        )}
      </span>
      <time
        dateTime={new Date(at).toISOString()}
        title={new Date(at).toLocaleString(locale())}
      >
        {ago(at)}
      </time>
    </span>
  );
};

const EditMemory = ({
  busy,
  memory,
  onCancel,
  onSave,
}: {
  busy: boolean;
  memory: AgentMemoryView;
  onCancel: () => void;
  onSave: (text: string) => void;
}): ReactNode => {
  const [text, setText] = useState(memory.text);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim() !== "") {
          onSave(text);
        }
      }}
    >
      <textarea
        aria-label={L("ui.agentMemories.words")}
        disabled={busy}
        maxLength={AGENT_MEMORY_LIMITS.text}
        onChange={(e) => {
          setText(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            onCancel();
          }
        }}
        rows={3}
        value={text}
      />
      <span className="agent-memory__actions">
        <button
          className="btn btn--primary btn--sm"
          disabled={busy || text.trim() === ""}
          type="submit"
        >
          {L("ui.memory.save")}
        </button>
        <button
          className="btn btn--sm"
          disabled={busy}
          onClick={() => {
            onCancel();
          }}
          type="button"
        >
          {L("ui.memory.cancel")}
        </button>
      </span>
    </form>
  );
};

const Actions = ({
  busy,
  onEdit,
  onRemove,
}: {
  busy: boolean;
  onEdit: () => void;
  onRemove: () => void;
}): ReactNode => {
  const [sure, setSure] = useState(false);
  if (sure) {
    return (
      <span className="agent-memory__actions" role="alert">
        <span className="small">{L("ui.agentMemories.removeSure")}</span>
        <button
          className="btn btn--sm"
          disabled={busy}
          onClick={() => {
            onRemove();
          }}
          type="button"
        >
          {L("ui.agentMemories.removeNow")}
        </button>
        <button
          className="text-btn"
          disabled={busy}
          onClick={() => {
            setSure(false);
          }}
          type="button"
        >
          {L("ui.memory.cancel")}
        </button>
      </span>
    );
  }
  return (
    <span className="agent-memory__actions">
      <button
        className="text-btn"
        onClick={() => {
          onEdit();
        }}
        type="button"
      >
        {L("ui.memory.edit")}
      </button>
      <button
        className="text-btn"
        onClick={() => {
          setSure(true);
        }}
        type="button"
      >
        {L("ui.agentMemories.remove")}
      </button>
    </span>
  );
};

const OneMemory = ({
  memory,
  named,
  onChanged,
}: {
  memory: AgentMemoryView;
  named: boolean;
  onChanged: () => void;
}): ReactNode => {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const { id } = memory;
  const change = async (ask: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await ask();
      setEditing(false);
      onChanged();
    } catch (error) {
      toast(message(error));
    }
    setBusy(false);
  };
  if (editing) {
    return (
      <li className="agent-memory">
        <EditMemory
          busy={busy}
          memory={memory}
          onCancel={() => {
            setEditing(false);
          }}
          onSave={(text) => {
            void change(async () => {
              await call("editAgentMemory", { id, text });
            });
          }}
        />
      </li>
    );
  }
  return (
    <li className="agent-memory">
      <p>{memory.text}</p>
      {!memory.used && (
        <p className="muted small">
          {L("ui.agentMemories.unused")}
          {memory.canEdit && ` ${L("ui.agentMemories.unusedEdit")}`}
        </p>
      )}
      <Origin memory={memory} named={named} />
      {memory.canEdit && (
        <Actions
          busy={busy}
          onEdit={() => {
            setEditing(true);
          }}
          onRemove={() => {
            void change(async () => {
              await call("removeAgentMemory", { id });
            });
          }}
        />
      )}
    </li>
  );
};

// Of one agent, or of every one this person sees, after `head`. `hit`: the words searched for, and `none` what stands for
// all of it when no memory has them.
export const AgentMemories = ({
  agentId,
  head,
  hit,
  none,
}: {
  agentId?: string;
  head?: ReactNode;
  hit?: (memory: { text: string }) => boolean;
  none?: ReactNode;
}): ReactNode => {
  const [rev, setRev] = useState(0);
  const read = useCallback(
    async () =>
      await call("agentMemories", agentId === undefined ? {} : { agentId }),
    [agentId]
  );
  const answer = useAnswer(read, rev);
  const { failed, value } = answer;
  const found = value?.memories.filter((m) => hit?.(m) ?? true) ?? [];
  const lacks =
    value !== undefined && !failed && found.length === 0 && none !== undefined;
  return (
    <>
      {!lacks && head}
      <Answered
        answer={answer}
        bare={lacks}
        name={L(
          agentId === undefined ? "ui.agentMemories.title" : "ui.memory.memory"
        )}
      >
        {({ more }) => (
          <>
            {lacks && none}
            {!lacks && found.length === 0 && (
              <p className="muted small">{L("ui.agentMemories.none")}</p>
            )}
            {!lacks && (
              <ul className="agent-memories">
                {found.map((m) => (
                  <OneMemory
                    key={m.id}
                    memory={m}
                    named={agentId === undefined}
                    onChanged={() => {
                      setRev((n) => n + 1);
                    }}
                  />
                ))}
              </ul>
            )}
            {!lacks && more && (
              <p className="muted small">{L("ui.agentMemories.more")}</p>
            )}
          </>
        )}
      </Answered>
    </>
  );
};

// On the Memory page, after what the person wrote for themselves, of which `found` says whether any has the `words`
// searched for. With none here, the section goes, as theirs do; with none anywhere, the page says so once.
export const MemoriesOfAgents = ({
  found,
  hit,
  shown,
  words,
}: {
  found: boolean;
  hit: (memory: { text: string }) => boolean;
  shown: boolean;
  words: string;
}): ReactNode => {
  const nowhere = !found && words !== "" && (
    <p className="read-empty">
      {L("ui.memory.noMemoryWith")} “{words}”.
    </p>
  );
  if (!shown || !serves("agentMemories")) {
    return nowhere;
  }
  return (
    <OneVoice>
      <section className="read-group">
        <AgentMemories
          head={
            <h2>
              {L("ui.agentMemories.title")}
              <span>{L("ui.agentMemories.lead")}</span>
            </h2>
          }
          hit={hit}
          {...(words === "" ? {} : { none: nowhere })}
        />
      </section>
    </OneVoice>
  );
};
