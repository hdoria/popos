// The AI providers of an installation on PostgreSQL (docs/postgres-agents.md),
// in People and roles, for the owner and administrators: connecting one with
// its key, checking, replacing and removing the key, and the model that
// answers by default. A key is typed here and never comes back: the server
// says its last characters. The list is read again on every 'ai' event and when
// an agent changes provider.
import { useEffect, useId, useState } from "react";
import type { SyntheticEvent, ReactNode } from "react";

import type { AiAccount } from "../../../shared/ai-accounts";
import { AI_CATALOG, KEY_PROVIDERS } from "../../../shared/ai-providers";
import type {
  AiChoice,
  AiConnection,
  AiConnectionState,
  KeyProvider,
  AiSettings,
} from "../../../shared/ai-providers";
import { L, locale } from "../../../shared/lang";
import { call } from "../rpc";
import { toast, useStore } from "../store";
import { LoadFailed } from "./AccessOrigins";
import { AiAccountsCard } from "./AiAccounts";
import { AiModelSelect } from "./AiModelSelect";
import { confirmDialog } from "./Dialogs";
import { message } from "./Invite";
import { Modal } from "./Modal";
import { Card } from "./Pages";
import { Icon } from "./ui";

const STATE: Record<AiConnectionState, { label: () => string; tone: string }> =
  {
    ready: { label: () => L("ui.aiProviders.ready"), tone: "tag tag--ok" },
    review: { label: () => L("ui.aiProviders.review"), tone: "tag tag--warn" },
    unreadable: {
      label: () => L("ui.aiProviders.unreadable"),
      tone: "tag tag--danger",
    },
  };

const failed = (e: unknown): void => {
  toast(message(e));
};

function detailsOf(c: AiConnection): string {
  const date =
    c.checkedAt === undefined
      ? undefined
      : new Date(c.checkedAt).toLocaleDateString(locale(), {
          dateStyle: "medium",
        });
  return [
    c.source === "server"
      ? L("ui.aiProviders.serverKey")
      : L("ui.aiProviders.keyEnds", { last4: c.last4 ?? "" }),
    ...(date === undefined ? [] : [L("ui.aiProviders.checkedOn", { date })]),
    ...(c.agents > 0 ? [L("ui.aiProviders.usedBy", { n: c.agents })] : []),
  ].join(" · ");
}

function hintOf(state: AiConnectionState): string | undefined {
  if (state === "ready") {
    return undefined;
  }
  return state === "review"
    ? L("ui.aiProviders.reviewHint")
    : L("ui.aiProviders.unreadableHint");
}

function Connection({
  connection: c,
  onType,
  serverHasKey,
}: {
  connection: AiConnection;
  onType: () => void;
  serverHasKey: boolean;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const provider = AI_CATALOG[c.provider].name;
  const hint = hintOf(c.state);
  const run = async (
    work: () => Promise<unknown>,
    done?: string
  ): Promise<void> => {
    setBusy(true);
    try {
      await work();
      if (done !== undefined) {
        toast(done, undefined, "ok");
      }
    } catch (error) {
      failed(error);
    }
    setBusy(false);
  };
  const check = async (): Promise<void> => {
    await run(
      async () => {
        await call("checkAiProvider", { provider: c.provider });
      },
      L("ui.aiProviders.checked", { provider })
    );
  };
  const remove = async (): Promise<void> => {
    const sure = await confirmDialog({
      body: serverHasKey
        ? L("ui.aiProviders.removeServerBody", { provider })
        : L("ui.aiProviders.removeBody", { provider }),
      confirm: L("ui.aiProviders.remove"),
      danger: true,
      title: L("ui.aiProviders.removeTitle", { provider }),
    });
    if (sure) {
      await run(async () => {
        await call("removeAiProvider", { provider: c.provider });
      });
    }
  };
  const named = <span className="sr-only"> {provider}</span>;
  return (
    <div
      className="table__row people-roles__role-row"
      data-provider={c.provider}
    >
      <div className="person-row__who grow">
        <strong>{provider}</strong>
        <span className="muted small">{detailsOf(c)}</span>
        {hint !== undefined && <span className="small">{hint}</span>}
      </div>
      <div className="people-roles__actions">
        <span className={STATE[c.state].tone}>{STATE[c.state].label()}</span>
        {c.state !== "unreadable" && (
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
          onClick={onType}
          type="button"
        >
          {c.source === "server"
            ? L("ui.aiProviders.useAnother")
            : L("ui.aiProviders.replace")}
          {named}
        </button>
        {c.source === "settings" && (
          <button
            className="btn btn--ghost btn--sm"
            disabled={busy}
            onClick={() => {
              remove().catch(failed);
            }}
            type="button"
          >
            {L("ui.aiProviders.remove")}
            {named}
          </button>
        )}
      </div>
    </div>
  );
}

// The default answers through a subscription that is not everyone's.
function DefaultAudience({ account: a }: { account: AiAccount }): ReactNode {
  if (a.answers === "everyone") {
    return null;
  }
  const person = a.owner;
  if (a.answers === "nobody") {
    return (
      <p className="note note--error" role="alert">
        {L("ui.aiAccounts.defaultNobody", { person })}
      </p>
    );
  }
  return (
    <p className="ai-accounts__rules small">
      {a.mine
        ? L("ui.aiAccounts.defaultOnlyYou")
        : L("ui.aiAccounts.defaultOnlyOne", { person })}
    </p>
  );
}

// Only its person can sign in to a subscription again.
function stoppedNote(
  choice: AiChoice | null,
  account: AiAccount | undefined
): string {
  if (choice?.account === undefined) {
    return L("ui.aiProviders.defaultStopped");
  }
  return account?.mine === false
    ? L("ui.aiAccounts.defaultStoppedOther", { person: account.owner })
    : L("ui.aiAccounts.defaultStopped");
}

function DefaultModel({ settings }: { settings: AiSettings }): ReactNode {
  const hint = useId();
  const [busy, setBusy] = useState(false);
  const choice = settings.default;
  const pick = async (next: AiChoice | null): Promise<void> => {
    setBusy(true);
    try {
      await call("setAiDefault", { choice: next });
    } catch (error) {
      failed(error);
    }
    setBusy(false);
  };
  const answers =
    choice?.provider ??
    (settings.serverModel === undefined ? undefined : "openai");
  const stopped =
    answers !== undefined &&
    (choice?.account === undefined
      ? !settings.connections.some(
          (c) => c.provider === answers && c.state === "ready"
        )
      : !settings.accounts.some(
          (a) => a.id === choice.account && a.state !== "signed-out"
        ));
  const account = settings.accounts.find((a) => a.id === choice?.account);
  // The server's own key went away with no default chosen.
  const missing = answers === undefined;
  return (
    <div className="ai-providers__default">
      <label className="field">
        <span className="field__label">{L("ui.aiProviders.default")}</span>
        <AiModelSelect
          accounts={settings.accounts.filter((a) => a.signedInAt !== undefined)}
          describedBy={hint}
          disabled={busy}
          none={
            settings.serverModel === undefined
              ? undefined
              : L("ui.aiProviders.fromServer", { model: settings.serverModel })
          }
          onChange={(next) => {
            pick(next).catch(failed);
          }}
          providers={settings.connections.map((c) => c.provider)}
          value={choice}
        />
        <span className="hint" id={hint}>
          {L("ui.aiProviders.defaultHint")}
        </span>
      </label>
      {missing && (
        <p className="note note--error" role="alert">
          {L("ui.aiProviders.defaultMissing")}
        </p>
      )}
      {stopped && (
        <p className="note note--error" role="alert">
          {stoppedNote(choice, account)}
        </p>
      )}
      {!stopped && account !== undefined && (
        <DefaultAudience account={account} />
      )}
    </div>
  );
}

function KeyDialog({
  onClose,
  provider: fixed,
  providers,
}: {
  onClose: () => void;
  provider: KeyProvider | undefined;
  providers: readonly KeyProvider[];
}): ReactNode {
  const [picked, setPicked] = useState(fixed ?? providers[0]);
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const hint = useId();
  const save = async (e: SyntheticEvent): Promise<void> => {
    e.preventDefault();
    if (picked === undefined || key.trim() === "" || busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await call("connectAiProvider", { key: key.trim(), provider: picked });
      onClose();
    } catch (error_) {
      setError(message(error_));
      setBusy(false);
    }
  };
  return (
    <Modal
      onClose={onClose}
      title={
        fixed === undefined
          ? L("ui.aiProviders.connectTitle")
          : L("ui.aiProviders.replaceTitle", {
              provider: AI_CATALOG[fixed].name,
            })
      }
    >
      <form
        onSubmit={(e) => {
          save(e).catch(failed);
        }}
      >
        {fixed === undefined && (
          <label className="field">
            <span className="field__label">{L("ui.aiProviders.provider")}</span>
            <select
              disabled={busy}
              onChange={(e) => {
                setPicked(providers.find((p) => p === e.target.value));
                setError(null);
              }}
              value={picked}
            >
              {providers.map((p) => (
                <option key={p} value={p}>
                  {AI_CATALOG[p].name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span className="field__label">{L("ui.aiProviders.key")}</span>
          <input
            aria-describedby={hint}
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
            {L("ui.aiProviders.keyHint")}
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

// The settings as the server has them now, whether they could not be read, and
// how to ask again.
function useAiSettings(): [AiSettings | null, boolean, () => void] {
  const rev = useStore((s) => s.aiRev);
  // How many agents chose each provider is in the list too.
  const chosen = useStore((s) =>
    s.agents
      .map(
        (a) =>
          `${a.id} ${a.ai?.provider ?? ""} ${a.ai?.account ?? ""} ${a.archived ?? false}`
      )
      .join(",")
  );
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [unread, setUnread] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    const read = async (): Promise<void> => {
      try {
        const found = await call("aiSettings");
        if (live) {
          setSettings(found);
          setUnread(false);
        }
      } catch {
        if (live) {
          setUnread(true);
        }
      }
    };
    read().catch(failed);
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each one says the list is old
  }, [rev, tries, chosen]);
  return [
    settings,
    unread,
    () => {
      setTries((n) => n + 1);
    },
  ];
}

const NoKeys = ({ signedIn }: { signedIn: boolean }): ReactNode => (
  <p className="muted small">
    {signedIn ? L("ui.aiProviders.emptyKeys") : L("ui.aiProviders.empty")}
  </p>
);

export function AiProvidersCard(): ReactNode {
  const [settings, unread, retry] = useAiSettings();
  // The provider whose key is being typed; "new": still to be picked.
  const [typing, setTyping] = useState<KeyProvider | "new" | null>(null);

  const connections = settings?.connections ?? [];
  const left = KEY_PROVIDERS.filter(
    (p) => !connections.some((c) => c.provider === p)
  );
  const signedIn =
    settings?.accounts.some((a) => a.signedInAt !== undefined) ?? false;
  return (
    <>
      {settings !== null && <AiAccountsCard accounts={settings.accounts} />}
      <Card
        action={
          settings !== null && left.length > 0 ? (
            <button
              className="btn btn--primary btn--sm"
              onClick={() => {
                setTyping("new");
              }}
              type="button"
            >
              <Icon name="plus" size={14} /> {L("ui.aiProviders.connect")}
            </button>
          ) : undefined
        }
        lead={L("ui.aiProviders.lead")}
        title={L("ui.aiProviders.title")}
      >
        {unread && <LoadFailed retry={retry} />}
        {settings === null && !unread && (
          <p className="muted small" role="status">
            {L("ui.account.loading")}
          </p>
        )}
        {settings !== null && connections.length === 0 && (
          <NoKeys signedIn={signedIn} />
        )}
        {connections.length > 0 && (
          <div className="table">
            {connections.map((c) => (
              <Connection
                connection={c}
                key={c.provider}
                onType={() => {
                  setTyping(c.provider);
                }}
                serverHasKey={
                  c.provider === "openai" && settings?.serverModel !== undefined
                }
              />
            ))}
          </div>
        )}
        {settings !== null &&
          (connections.length > 0 || signedIn || settings.default !== null) && (
            <DefaultModel settings={settings} />
          )}
        {typing !== null && (
          <KeyDialog
            onClose={() => {
              setTyping(null);
            }}
            provider={typing === "new" ? undefined : typing}
            providers={left}
          />
        )}
      </Card>
    </>
  );
}
