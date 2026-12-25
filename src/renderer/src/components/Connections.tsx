// The outside services of an installation on PostgreSQL
// (docs/postgres-connectors.md), in People and roles, for the owner and
// administrators. The list is read again on every 'connections' event.
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";

import type {
  ConnectionsView,
  ConnectionView,
} from "../../../shared/connections";
import { L } from "../../../shared/lang";
import { call } from "../rpc";
import { NoAnswer } from "../rpc-errors";
import { serves } from "../served";
import { toast, useStore } from "../store";
import { LoadFailed } from "./AccessOrigins";
import { AllowedDestinations } from "./AllowedDestinations";
import {
  ConnectionDialog,
  connectionHint,
  connectionTag,
} from "./ConnectionDialog";
import { CatalogLogo } from "./ConnectorStore";
import { ConnectServiceDialog, remoteEntry } from "./ConnectService";
import { message } from "./Invite";
import { Card } from "./Pages";
import { Icon } from "./ui";

const failed = (e: unknown): void => {
  toast(message(e));
};

export function ConnectionLogo({ catalog }: { catalog?: string }): ReactNode {
  const entry = remoteEntry(catalog);
  if (entry !== undefined) {
    return <CatalogLogo entry={entry} size={30} />;
  }
  return (
    <span className="catalog__logo catalog__logo--own connections__own">
      <Icon name="globe" size={15} />
    </span>
  );
}

function Row({
  connection: c,
  onOpen,
}: {
  connection: ConnectionView;
  onOpen: () => void;
}): ReactNode {
  const tag = connectionTag(c);
  const hint = connectionHint(c);
  return (
    <div
      className="table__row people-roles__role-row"
      data-connection={c.id}
      data-state={c.state}
    >
      <ConnectionLogo catalog={c.catalog} />
      <div className="person-row__who grow">
        <strong>{c.name}</strong>
        <span className="muted small">
          {c.access.length === 0
            ? L("ui.connections.noAgentYet")
            : L("ui.connections.usedBy", { n: c.access.length })}
          {" · "}
          {L("ui.connections.tools", { reads: c.reads, writes: c.writes })}
        </span>
        {hint !== undefined && <span className="small">{hint}</span>}
      </div>
      <div className="people-roles__actions">
        <span className={tag.tone}>{tag.label}</span>
        <button className="btn btn--sm" onClick={onOpen} type="button">
          {L("ui.connections.manage")}
          <span className="sr-only"> {c.name}</span>
        </button>
      </div>
    </div>
  );
}

// "new": the catalog. manage, again: the connector it is about.
type Open = "new" | { manage: string } | { again: string };

function Dialogs({
  open,
  setOpen,
  view,
}: {
  open: Open;
  setOpen: (open: Open | null) => void;
  view: ConnectionsView;
}): ReactNode {
  const close = useCallback(() => {
    setOpen(null);
  }, [setOpen]);
  if (open === "new") {
    return (
      <ConnectServiceDialog
        callback={view.callback}
        onClose={close}
        signedIn={view.signedIn}
      />
    );
  }
  const id = "manage" in open ? open.manage : open.again;
  const connection = view.connections.find((c) => c.id === id);
  if (connection === undefined) {
    return null;
  }
  if ("again" in open) {
    return (
      <ConnectServiceDialog
        again={connection}
        callback={view.callback}
        onClose={close}
        signedIn={view.signedIn}
      />
    );
  }
  return (
    <ConnectionDialog
      connection={connection}
      onClose={close}
      onReconnect={() => {
        setOpen({ again: id });
      }}
    />
  );
}

// A read the network lost is asked for again by itself, after each of these. A
// Wi-Fi that changes, or a container that comes up beside the server, drops
// every request under way, and the next one goes through.
const AGAIN_MS = [1000, 3000, 9000];

export function ConnectionsCard(): ReactNode {
  const rev = useStore((s) => s.connectionsRev);
  const [view, setView] = useState<ConnectionsView | null>(null);
  const [unread, setUnread] = useState(false);
  const [tries, setTries] = useState(0);
  const [open, setOpen] = useState<Open | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (lost: number): Promise<void> => {
      try {
        const found = await call("connections");
        if (live) {
          setView(found);
          setUnread(false);
        }
      } catch (error) {
        if (!live) {
          return;
        }
        const wait = error instanceof NoAnswer ? AGAIN_MS[lost] : undefined;
        // The first one lost is not worth a word: the next is on its way.
        if (lost > 0 || wait === undefined) {
          setUnread(true);
        }
        if (wait !== undefined) {
          timer = setTimeout(() => {
            read(lost + 1).catch(failed);
          }, wait);
        }
      }
    };
    read(0).catch(failed);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each one says the list is old
  }, [rev, tries]);
  return (
    <>
      <Card
        action={
          view === null ? undefined : (
            <button
              className="btn btn--primary btn--sm"
              onClick={() => {
                setOpen("new");
              }}
              type="button"
            >
              <Icon name="plus" size={14} /> {L("ui.connections.connect")}
            </button>
          )
        }
        lead={L("ui.connections.lead")}
        title={L("ui.connections.title")}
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
        {view?.connections.length === 0 && (
          <p className="muted small">{L("ui.connections.empty")}</p>
        )}
        {view !== null && view.connections.length > 0 && (
          <div className="table">
            {view.connections.map((c) => (
              <Row
                connection={c}
                key={c.id}
                onOpen={() => {
                  setOpen({ manage: c.id });
                }}
              />
            ))}
          </div>
        )}
        {view !== null && open !== null && (
          <Dialogs open={open} setOpen={setOpen} view={view} />
        )}
      </Card>
      {view !== null && serves("setDestinations") && (
        <AllowedDestinations rules={view.destinations} />
      )}
    </>
  );
}
