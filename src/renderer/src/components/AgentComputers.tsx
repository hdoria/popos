// Where agents run code (docs/agent-computers.md), in People and roles, for the
// owner and administrators: the runners connected to this server and the agents
// that may use one. Read again on every 'agent_computers' event.
import { useEffect, useId, useState } from "react";
import type { ReactNode } from "react";

import { COMPUTER_LIMITS } from "../../../shared/computers";
import type { ComputersView, RunnerView } from "../../../shared/computers";
import { L } from "../../../shared/lang";
import { call } from "../rpc";
import { toast, useStore } from "../store";
import { useCopy } from "../use-copy";
import { LoadFailed } from "./AccessOrigins";
import { confirmDialog } from "./Dialogs";
import { message } from "./Invite";
import { Modal } from "./Modal";
import { Card, Toggle } from "./Pages";
import { Icon } from "./ui";

import "../people-roles.css";

const failed = (e: unknown): void => {
  toast(message(e));
};

function standing(r: RunnerView): {
  hint?: string;
  label: string;
  tone: string;
} {
  if (!r.connected) {
    return {
      hint: L("ui.computers.offHint"),
      label: L("ui.computers.off"),
      tone: "tag tag--warn",
    };
  }
  const hints = [
    ...(r.refused > 0 ? [L("ui.computers.refusedHint", { n: r.refused })] : []),
    ...(r.silent > 0 ? [L("ui.computers.silentHint", { n: r.silent })] : []),
  ];
  const isolated = r.ready > 0 || r.refused === 0;
  return {
    ...(hints.length > 0 ? { hint: hints.join(" ") } : {}),
    label: isolated ? L("ui.computers.on") : L("ui.computers.refused"),
    tone: r.ready > 0 ? "tag tag--ok" : "tag tag--warn",
  };
}

function Row({ runner: r }: { runner: RunnerView }): ReactNode {
  const [busy, setBusy] = useState<"remove" | "test" | null>(null);
  const { hint, label, tone } = standing(r);
  const test = async (): Promise<void> => {
    setBusy("test");
    try {
      await call("checkRunner", { id: r.id });
      toast(L("ui.computers.tested", { name: r.name }), undefined, "ok");
    } catch (error) {
      failed(error);
    }
    setBusy(null);
  };
  const remove = async (): Promise<void> => {
    const sure = await confirmDialog({
      body: L("ui.computers.removeBody"),
      confirm: L("ui.computers.remove"),
      danger: true,
      title: L("ui.computers.removeTitle", { name: r.name }),
    });
    if (!sure) {
      return;
    }
    setBusy("remove");
    try {
      await call("removeRunner", { id: r.id });
    } catch (error) {
      failed(error);
    }
    setBusy(null);
  };
  return (
    <div className="table__row people-roles__role-row" data-runner={r.id}>
      <div className="person-row__who grow">
        <strong>{r.name}</strong>
        {r.connected && (
          <span className="muted small">
            {L("ui.computers.ready", { n: r.ready })}
          </span>
        )}
        {hint !== undefined && <span className="small">{hint}</span>}
      </div>
      <div className="people-roles__actions">
        <span className={tone}>{label}</span>
        <button
          className="btn btn--sm"
          disabled={busy !== null || !r.connected}
          onClick={() => {
            void test();
          }}
          type="button"
        >
          {busy === "test" ? L("ui.computers.testing") : L("ui.computers.test")}
          <span className="sr-only"> {r.name}</span>
        </button>
        <button
          className="btn btn--ghost btn--sm"
          disabled={busy !== null}
          onClick={() => {
            void remove();
          }}
          type="button"
        >
          {L("ui.computers.remove")}
          <span className="sr-only"> {r.name}</span>
        </button>
      </div>
    </div>
  );
}

// The server keeps only what proves the key, so it is shown this once.
function NewKey({
  lines,
  onClose,
  reaches,
}: {
  lines: string;
  onClose: () => void;
  reaches: boolean;
}): ReactNode {
  const [copied, copy] = useCopy(lines);
  return (
    <>
      <p className="small modal__lead">{L("ui.computers.keyLead")}</p>
      <textarea
        aria-label={L("ui.computers.keyLines")}
        autoFocus
        className="mono computers__key"
        onFocus={(e) => {
          e.target.select();
        }}
        readOnly
        rows={3}
        spellCheck={false}
        value={lines}
      />
      {!reaches && (
        <p className="small modal__lead">{L("ui.computers.keyAddress")}</p>
      )}
      <p className="small modal__lead">{L("ui.computers.keyOnce")}</p>
      <footer className="modal__foot">
        <button className="btn btn--sm" onClick={copy} type="button">
          <Icon name={copied ? "check" : "copy"} size={14} />{" "}
          <span aria-live="polite">
            {copied ? L("ui.harnessKeys.copied") : L("ui.harnessKeys.copy")}
          </span>
        </button>
        <span className="grow" />
        <button
          className="btn btn--primary btn--sm"
          onClick={onClose}
          type="button"
        >
          {L("ui.computers.done")}
        </button>
      </footer>
    </>
  );
}

function ConnectDialog({
  onClose,
  view: { reaches, server },
}: {
  onClose: () => void;
  view: ComputersView;
}): ReactNode {
  const hint = useId();
  const [name, setName] = useState("");
  const [key, setKey] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const able = !busy && name.trim() !== "";
  const create = async (): Promise<void> => {
    setBusy(true);
    setSaid(null);
    try {
      const added = await call("addRunner", { name: name.trim() });
      setKey(added.key);
    } catch (error) {
      setSaid(message(error));
    }
    setBusy(false);
  };
  if (key !== null) {
    return (
      <Modal
        onClose={onClose}
        title={L("ui.computers.keyTitle", { name: name.trim() })}
      >
        <NewKey
          lines={`POPOS_SERVER_URL=${server}\nPOPOS_RUNNER_KEY=${key}`}
          onClose={onClose}
          reaches={reaches}
        />
      </Modal>
    );
  }
  return (
    <Modal onClose={onClose} title={L("ui.computers.connect")}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (able) {
            void create();
          }
        }}
      >
        <label className="field">
          <span className="field__label">{L("ui.computers.name")}</span>
          <input
            aria-describedby={hint}
            autoFocus
            disabled={busy}
            maxLength={COMPUTER_LIMITS.name}
            onChange={(e) => {
              setName(e.target.value);
            }}
            value={name}
          />
          <span className="hint" id={hint}>
            {L("ui.computers.nameHint")}
          </span>
        </label>
        {said !== null && (
          <p className="field__error" role="alert">
            {said}
          </p>
        )}
        <footer className="modal__foot">
          <span className="grow" />
          <button
            className="btn btn--ghost btn--sm"
            onClick={onClose}
            type="button"
          >
            {L("ui.dialogs.cancel")}
          </button>
          <button
            className="btn btn--primary btn--sm"
            disabled={!able}
            type="submit"
          >
            {L("ui.computers.create")}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

function Access({ allowed }: { allowed: readonly string[] }): ReactNode {
  const agents = useStore((s) => s.agents);
  const [saving, setSaving] = useState<string | null>(null);
  const active = agents.filter((a) => !a.archived);
  const pick = async (agentId: string, on: boolean): Promise<void> => {
    setSaving(agentId);
    try {
      await call("setComputerAccess", { agentId, allowed: on });
    } catch (error) {
      failed(error);
    }
    setSaving(null);
  };
  return (
    <section className="connection__part computers__access">
      <h3>{L("ui.computers.access")}</h3>
      <p className="muted small">{L("ui.computers.accessHint")}</p>
      {active.length === 0 && (
        <p className="muted small">{L("ui.connections.noAgents")}</p>
      )}
      <div className="table">
        {active.map((a) => (
          <div className="table__row" data-agent={a.id} key={a.id}>
            <span className="grow truncate">{a.name}</span>
            <Toggle
              disabled={saving === a.id}
              label={a.name}
              on={allowed.includes(a.id)}
              onChange={(on) => {
                void pick(a.id, on);
              }}
            />
          </div>
        ))}
      </div>
    </section>
  );
}

export function AgentComputersCard(): ReactNode {
  const rev = useStore((s) => s.computersRev);
  const [view, setView] = useState<ComputersView | null>(null);
  const [unread, setUnread] = useState(false);
  const [tries, setTries] = useState(0);
  const [connecting, setConnecting] = useState(false);
  useEffect(() => {
    let live = true;
    const read = async (): Promise<void> => {
      try {
        const found = await call("agentComputers");
        if (live) {
          setView(found);
          setUnread(false);
        }
      } catch {
        if (live) {
          setUnread(true);
        }
      }
    };
    void read();
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each one says the list is old
  }, [rev, tries]);
  return (
    <Card
      action={
        view === null ? undefined : (
          <button
            className="btn btn--sm"
            onClick={() => {
              setConnecting(true);
            }}
            type="button"
          >
            <Icon name="plus" size={14} /> {L("ui.computers.connect")}
          </button>
        )
      }
      lead={L("ui.computers.lead")}
      title={L("ui.computers.title")}
    >
      {unread && (
        <LoadFailed
          retry={() => {
            setTries((n) => n + 1);
          }}
        />
      )}
      {view === null && !unread && (
        <p className="muted small" role="status">
          {L("ui.account.loading")}
        </p>
      )}
      {view?.runners.length === 0 && (
        <p className="muted small">{L("ui.computers.empty")}</p>
      )}
      {view !== null && view.runners.length > 0 && (
        <>
          <p className="muted small">{L("ui.computers.notYet")}</p>
          <div className="table">
            {view.runners.map((r) => (
              <Row key={r.id} runner={r} />
            ))}
          </div>
        </>
      )}
      {/* What an agent was given stays without any computer, for the next one. */}
      {view !== null && view.runners.length + view.agents.length > 0 && (
        <Access allowed={view.agents} />
      )}
      {view !== null && connecting && (
        <ConnectDialog
          onClose={() => {
            setConnecting(false);
          }}
          view={view}
        />
      )}
    </Card>
  );
}
