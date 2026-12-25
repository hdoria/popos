// One connected service (docs/postgres-connectors.md): what each agent may do
// with it, the only place that is set, its tools, and what keeps it working.
import { useEffect, useId, useState } from "react";
import type { ReactNode, SyntheticEvent } from "react";

import { isConnectionLevel } from "../../../shared/connections";
import type {
  ConnectionLevel,
  ConnectionState,
  ConnectionTool,
  ConnectionView,
} from "../../../shared/connections";
import { placeOf } from "../../../shared/destinations";
import { L, locale } from "../../../shared/lang";
import { call } from "../rpc";
import { toast, useStore } from "../store";
import { LoadFailed } from "./AccessOrigins";
import { confirmDialog } from "./Dialogs";
import { message } from "./Invite";
import { Modal } from "./Modal";

const CONNECTION_STATE: Record<
  ConnectionState,
  { hint?: () => string; label: () => string; tone: string }
> = {
  ready: { label: () => L("ui.connections.ready"), tone: "tag tag--ok" },
  review: {
    hint: () => L("ui.connections.reviewHint"),
    label: () => L("ui.connections.review"),
    tone: "tag tag--warn",
  },
  signin: {
    hint: () => L("ui.connections.signinHint"),
    label: () => L("ui.connections.signin"),
    tone: "tag tag--danger",
  },
  unreadable: {
    hint: () => L("ui.connections.unreadableHint"),
    label: () => L("ui.connections.signin"),
    tone: "tag tag--danger",
  },
};

// Works, and the team's list keeps every agent away from it, or away from where
// its sign-in is renewed: then they use it until it has to be.
const stopped = (c: ConnectionView): "renewal" | "service" | undefined => {
  if (c.state !== "ready" || c.blocked === undefined) {
    return undefined;
  }
  return c.blocked.includes(placeOf(new URL(c.origin))) ? "service" : "renewal";
};

export const connectionTag = (
  c: ConnectionView
): { label: string; tone: string } => {
  const at = stopped(c);
  if (at !== undefined) {
    const label =
      at === "service"
        ? L("ui.connections.blocked")
        : L("ui.connections.renewalBlocked");
    return { label, tone: "tag tag--warn" };
  }
  const { label, tone } = CONNECTION_STATE[c.state];
  return { label: label(), tone };
};

export const connectionHint = (c: ConnectionView): string | undefined => {
  const at = stopped(c);
  if (at !== undefined) {
    const places = c.blocked?.join(", ") ?? "";
    return at === "service"
      ? L("ui.connections.blockedHint", { places })
      : L("ui.connections.renewalBlockedHint", { places });
  }
  // Connected with no sign-in, there is none to do again.
  return c.auth === "none" && c.state === "signin"
    ? L("ui.connections.nowSignsIn")
    : CONNECTION_STATE[c.state].hint?.();
};

const failed = (e: unknown): void => {
  toast(message(e));
};

const LEVEL: Record<ConnectionLevel, () => string> = {
  none: () => L("ui.connections.levelNone"),
  read: () => L("ui.connections.levelRead"),
  write: () => L("ui.connections.levelWrite"),
};

function Access({ connection: c }: { connection: ConnectionView }): ReactNode {
  const agents = useStore((s) => s.agents);
  const [saving, setSaving] = useState<string | null>(null);
  const hint = useId();
  const active = agents.filter((a) => !a.archived);
  const pick = async (agentId: string, level: ConnectionLevel) => {
    setSaving(agentId);
    try {
      await call("setConnectionAccess", { agentId, id: c.id, level });
    } catch (error) {
      failed(error);
    }
    setSaving(null);
  };
  return (
    <section className="connection__part">
      <h3>{L("ui.connections.access")}</h3>
      <p className="muted small" id={hint}>
        {L("ui.connections.accessHint")}
      </p>
      {active.length === 0 && (
        <p className="muted small">{L("ui.connections.noAgents")}</p>
      )}
      <div className="table">
        {active.map((a) => (
          <label className="table__row connection__agent" key={a.id}>
            <span className="grow truncate">{a.name}</span>
            <select
              aria-describedby={hint}
              disabled={saving === a.id}
              onChange={(e) => {
                const { value } = e.target;
                if (isConnectionLevel(value)) {
                  pick(a.id, value).catch(failed);
                }
              }}
              value={c.access.find((x) => x.agentId === a.id)?.level ?? "none"}
            >
              {(["none", "read", "write"] as const).map((level) => (
                <option key={level} value={level}>
                  {LEVEL[level]()}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
    </section>
  );
}

function Tools({ connection: c }: { connection: ConnectionView }): ReactNode {
  const [open, setOpen] = useState(false);
  const [tools, setTools] = useState<ConnectionTool[] | null>(null);
  const [unread, setUnread] = useState(false);
  const [tries, setTries] = useState(0);
  const { checkedAt, id } = c;
  useEffect(() => {
    let live = open;
    const read = async (): Promise<void> => {
      try {
        const found = await call("connectionTools", { id });
        if (live) {
          setTools(found);
          setUnread(false);
        }
      } catch {
        if (live) {
          setUnread(true);
        }
      }
    };
    if (open) {
      read().catch(failed);
    }
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new check or try says the list is old
  }, [open, id, checkedAt, tries]);
  return (
    <details
      className="connection__part"
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
      }}
    >
      <summary>
        {L("ui.connections.tools", { reads: c.reads, writes: c.writes })}
      </summary>
      <p className="muted small">{L("ui.connections.toolsHint")}</p>
      {c.leftOut > 0 && (
        <p className="muted small">
          {L("ui.connections.leftOut", { n: c.leftOut })}
        </p>
      )}
      {unread && (
        <LoadFailed
          retry={() => {
            setTries((n) => n + 1);
          }}
        />
      )}
      {tools === null && !unread && (
        <p className="muted small" role="status">
          {L("ui.account.loading")}
        </p>
      )}
      <ul className="connection__tools">
        {(tools ?? []).map((t) => (
          <li key={t.name}>
            <span className={t.reads ? "tag" : "tag tag--warn"}>
              {t.reads ? L("ui.connections.reads") : L("ui.connections.writes")}
            </span>
            <span className="connection__tool">
              <code>{t.name}</code>
              <span className="muted small">{t.description}</span>
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function Rename({ connection: c }: { connection: ConnectionView }): ReactNode {
  const [name, setName] = useState(c.name);
  const [busy, setBusy] = useState(false);
  const save = async (e: SyntheticEvent): Promise<void> => {
    e.preventDefault();
    setBusy(true);
    try {
      await call("renameConnection", { id: c.id, name });
    } catch (error) {
      failed(error);
    }
    setBusy(false);
  };
  return (
    <form
      className="connection__name"
      onSubmit={(e) => {
        save(e).catch(failed);
      }}
    >
      <label className="field grow">
        <span className="field__label">{L("ui.connections.name")}</span>
        <input
          autoComplete="off"
          onChange={(e) => {
            setName(e.target.value);
          }}
          value={name}
        />
      </label>
      <button
        className="btn btn--sm"
        disabled={busy || name.trim() === "" || name.trim() === c.name}
        type="submit"
      >
        {L("ui.connections.rename")}
      </button>
    </form>
  );
}

export function ConnectionDialog({
  connection: c,
  onClose,
  onReconnect,
}: {
  connection: ConnectionView;
  onClose: () => void;
  onReconnect: () => void;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const tag = connectionTag(c);
  const hint = connectionHint(c);
  const check = async (): Promise<void> => {
    setBusy(true);
    try {
      await call("checkConnection", { id: c.id });
      toast(L("ui.connections.checked", { name: c.name }), undefined, "ok");
    } catch (error) {
      failed(error);
    }
    setBusy(false);
  };
  const remove = async (): Promise<void> => {
    const sure = await confirmDialog({
      body: L("ui.connections.removeBody", { name: c.name }),
      confirm: L("ui.connections.remove"),
      danger: true,
      title: L("ui.connections.removeTitle", { name: c.name }),
    });
    if (!sure) {
      return;
    }
    setBusy(true);
    try {
      await call("removeConnection", { id: c.id });
      onClose();
    } catch (error) {
      failed(error);
      setBusy(false);
    }
  };
  const date = new Date(c.checkedAt).toLocaleDateString(locale(), {
    dateStyle: "medium",
  });
  return (
    <Modal className="connection" onClose={onClose} title={c.name}>
      <p className="connection__state">
        <span className={tag.tone}>{tag.label}</span>
        <span className="muted small">{c.origin}</span>
        <span className="muted small">
          {L("ui.connections.checkedOn", { date })}
        </span>
      </p>
      {hint !== undefined && <p className="note">{hint}</p>}
      <Access connection={c} />
      <Tools connection={c} />
      <Rename connection={c} key={c.name} />
      <footer className="modal__foot row--wrap">
        <button
          className="btn btn--ghost btn--sm"
          disabled={busy}
          onClick={() => {
            remove().catch(failed);
          }}
          type="button"
        >
          {L("ui.connections.remove")}
        </button>
        <span className="grow" />
        {c.auth !== "none" && (
          <button
            className="btn btn--sm"
            disabled={busy}
            onClick={onReconnect}
            type="button"
          >
            {L("ui.connections.reconnect")}
          </button>
        )}
        {c.state !== "unreadable" && (
          <button
            className="btn btn--primary btn--sm"
            disabled={busy}
            onClick={() => {
              check().catch(failed);
            }}
            type="button"
          >
            {busy ? L("ui.connections.checking") : L("ui.connections.check")}
          </button>
        )}
      </footer>
    </Modal>
  );
}
