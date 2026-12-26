// The key agents search the web with, on PostgreSQL
// (docs/adr/0018-paginas-da-web.md), beside the connectors in People and roles,
// for the owner and administrators. It is typed here, checked by the service
// before it is kept, and never comes back: the server says its last characters.
// Read again on every 'connections' event, so another tab's change shows here.
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode, SyntheticEvent } from "react";

import type { AiConnectionState } from "../../../shared/ai-providers";
import { L, locale } from "../../../shared/lang";
import { SEARCH_SERVICE } from "../../../shared/web-search";
import type {
  WebSearchKey,
  WebSearchSettings,
} from "../../../shared/web-search";
import { readAgain } from "../read-again";
import { call } from "../rpc";
import { toast, useStore } from "../store";
import { LoadFailed } from "./AccessOrigins";
import { STATE } from "./AiProviders";
import { confirmDialog } from "./Dialogs";
import { message } from "./Invite";
import { Modal } from "./Modal";
import { Card } from "./Pages";
import { Icon } from "./ui";

const service = SEARCH_SERVICE;
const SITE = "exa.ai";

const failed = (e: unknown): void => {
  toast(message(e));
};

const HINT: Record<AiConnectionState, (() => string) | undefined> = {
  ready: undefined,
  review: () => L("ui.webSearchKey.reviewHint"),
  unreadable: () => L("ui.webSearchKey.unreadableHint"),
};

function KeyDialog({
  onClose,
  replaces,
}: {
  onClose: () => void;
  replaces: boolean;
}): ReactNode {
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Closed while the key was on its way, there may be another one open.
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const hint = useId();
  const leaves = useId();
  const save = async (e: SyntheticEvent): Promise<void> => {
    e.preventDefault();
    if (key.trim() === "" || busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await call("setWebSearchKey", { key: key.trim() });
      if (open.current) {
        onClose();
      }
    } catch (error_) {
      if (!open.current) {
        failed(error_);
        return;
      }
      setError(message(error_));
      setBusy(false);
    }
  };
  return (
    <Modal
      onClose={onClose}
      title={
        replaces
          ? L("ui.aiProviders.replaceTitle", { provider: service })
          : L("ui.webSearchKey.addTitle", { service })
      }
    >
      <form
        onSubmit={(e) => {
          save(e).catch(failed);
        }}
      >
        <p className="modal__lead" id={leaves}>
          {L("ui.webSearchKey.goesOut", { service })}
        </p>
        <label className="field">
          <span className="field__label">{L("ui.aiProviders.key")}</span>
          <input
            aria-describedby={`${leaves} ${hint}`}
            autoComplete="off"
            autoFocus
            disabled={busy}
            onChange={(e) => {
              setKey(e.target.value);
              setError(null);
            }}
            spellCheck={false}
            type="password"
            value={key}
          />
          <span className="hint" id={hint}>
            {L("ui.webSearchKey.keyHint", { service, site: SITE })}
          </span>
        </label>
        {error !== null && (
          <p className="field__error" role="alert">
            {error}
          </p>
        )}
        <footer className="modal__foot row--wrap">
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
            disabled={busy || key.trim() === ""}
            type="submit"
          >
            {busy ? L("ui.aiProviders.checking") : L("ui.aiProviders.save")}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

const detailsOf = ({ checkedAt, last4 }: WebSearchKey): string => {
  const date = new Date(checkedAt).toLocaleDateString(locale(), {
    dateStyle: "medium",
  });
  return [
    L("ui.aiProviders.keyEnds", { last4 }),
    L("ui.aiProviders.checkedOn", { date }),
  ].join(" · ");
};

function KeyRow({
  onReplace,
  searchKey,
}: {
  onReplace: () => void;
  searchKey: WebSearchKey;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const { state } = searchKey;
  const hint = HINT[state]?.();
  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      failed(error);
    }
    setBusy(false);
  };
  const check = async (): Promise<void> => {
    await run(async () => {
      await call("checkWebSearchKey");
      toast(
        L("ui.aiProviders.checked", { provider: service }),
        undefined,
        "ok"
      );
    });
  };
  const remove = async (): Promise<void> => {
    const sure = await confirmDialog({
      body: L("ui.webSearchKey.removeBody", { service }),
      confirm: L("ui.aiProviders.remove"),
      danger: true,
      title: L("ui.aiProviders.removeTitle", { provider: service }),
    });
    if (sure) {
      await run(async () => {
        await call("removeWebSearchKey");
      });
    }
  };
  const named = <span className="sr-only"> {service}</span>;
  return (
    <div className="table__row people-roles__role-row" data-state={state}>
      <span className="catalog__logo catalog__logo--own connections__own">
        <Icon name="search" size={15} />
      </span>
      <div className="person-row__who grow">
        <div className="ai-accounts__name">
          <strong>{service}</strong>
          <span className={STATE[state].tone}>{STATE[state].label()}</span>
        </div>
        <span className="muted small">{detailsOf(searchKey)}</span>
        {hint !== undefined && <span className="small">{hint}</span>}
      </div>
      <div className="people-roles__actions">
        {state !== "unreadable" && (
          <button
            className="btn btn--sm"
            disabled={busy}
            onClick={() => {
              check().catch(failed);
            }}
            type="button"
          >
            {L("ui.aiProviders.check")}
            {named}
          </button>
        )}
        <button
          className="btn btn--sm"
          disabled={busy}
          onClick={onReplace}
          type="button"
        >
          {L("ui.aiProviders.replace")}
          {named}
        </button>
        <button
          className="icon-btn"
          disabled={busy}
          onClick={() => {
            remove().catch(failed);
          }}
          title={L("ui.aiProviders.remove")}
          type="button"
        >
          <Icon name="trash" />
          <span className="sr-only">
            {L("ui.aiProviders.remove")} {service}
          </span>
        </button>
      </div>
    </div>
  );
}

export function WebSearchCard(): ReactNode {
  const rev = useStore((s) => s.connectionsRev);
  const [settings, setSettings] = useState<WebSearchSettings | null>(null);
  const [unread, setUnread] = useState(false);
  const [tries, setTries] = useState(0);
  const [typing, setTyping] = useState(false);
  useEffect(
    () =>
      readAgain(
        async () => await call("webSearch"),
        (found) => {
          setSettings(found);
          setUnread(false);
        },
        (again, lost) => {
          // The first one lost is not worth a word: the next is on its way.
          if (lost > 0 || !again) {
            setUnread(true);
          }
        }
      ),
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each one says what was read is old
    [rev, tries]
  );
  const key = settings?.key ?? null;
  const onType = (): void => {
    setTyping(true);
  };
  return (
    <Card
      action={
        settings !== null && key === null ? (
          <button
            className="btn btn--primary btn--sm"
            onClick={onType}
            type="button"
          >
            <Icon name="plus" size={14} /> {L("ui.webSearchKey.add")}
          </button>
        ) : undefined
      }
      lead={L("ui.webSearchKey.lead", { service })}
      title={L("ui.webSearchKey.title")}
    >
      {unread && (
        <LoadFailed
          retry={() => {
            setTries((n) => n + 1);
          }}
        />
      )}
      {settings === null && !unread && (
        <p className="muted small" role="status">
          {L("ui.account.loading")}
        </p>
      )}
      {settings !== null && key === null && (
        <p className="muted small">{L("ui.webSearchKey.empty")}</p>
      )}
      {key !== null && (
        <div className="table">
          <KeyRow onReplace={onType} searchKey={key} />
        </div>
      )}
      {typing && (
        <KeyDialog
          onClose={() => {
            setTyping(false);
          }}
          replaces={key !== null}
        />
      )}
    </Card>
  );
}
