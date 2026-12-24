// Signing in with the company's account (docs/adr/0014), in People and roles:
// the owner's card, where the identity provider is connected, and each person's
// own row in their profile, where they link the account they have there.
import { useEffect, useState } from "react";
import type { ReactNode, SyntheticEvent } from "react";

import { COMPANY_LIMITS } from "../../../shared/company-sign-in";
import type {
  CompanySignIn,
  MyCompanyAccount,
} from "../../../shared/company-sign-in";
import { L, lang, locale } from "../../../shared/lang";
import { call } from "../rpc";
import { toast, useStore } from "../store";
import { LoadFailed } from "./AccessOrigins";
import { confirmDialog } from "./Dialogs";
import { message } from "./Invite";
import { Modal } from "./Modal";
import { Card } from "./Pages";
import { hasServers } from "./Servers";
import { Icon } from "./ui";

type Connected = NonNullable<CompanySignIn["connected"]>;

const failed = (e: unknown): void => {
  toast(message(e));
};

const dateOf = (at: number): string =>
  new Date(at).toLocaleDateString(locale());

const askSettings = async (): Promise<CompanySignIn> =>
  await call("companySignIn");

const askMine = async (): Promise<MyCompanyAccount> =>
  await call("myCompanyAccount");

// Reads an answer again whenever the provider or an account linked to it
// changes. The last answer stays while the next one is on its way.
function useRead<T>(
  read: () => Promise<T>
): [seen: T | undefined, set: (now: T) => void, retry?: () => void] {
  const rev = useStore((s) => s.companySignInRev);
  const [seen, setSeen] = useState<T>();
  const [unread, setUnread] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    const ask = async (): Promise<void> => {
      try {
        const now = await read();
        if (live) {
          setSeen(now);
          setUnread(false);
        }
      } catch {
        if (live) {
          setUnread(true);
        }
      }
    };
    void ask();
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the last two say the answer is old
  }, [read, rev, tries]);
  return [
    seen,
    setSeen,
    unread
      ? () => {
          setTries((n) => n + 1);
        }
      : undefined,
  ];
}

// ---------- the owner's ----------

function Field({
  autoFocus = false,
  hint,
  label,
  max,
  name,
  placeholder,
  required = true,
  secret = false,
  value,
}: {
  autoFocus?: boolean;
  hint?: string;
  label: string;
  max: number;
  name: string;
  placeholder?: string;
  required?: boolean;
  secret?: boolean;
  value?: string;
}): ReactNode {
  return (
    <label className="field">
      <span className="field__label">{label}</span>
      <input
        aria-describedby={hint === undefined ? undefined : `company-${name}`}
        autoComplete="off"
        autoFocus={autoFocus}
        defaultValue={value}
        maxLength={max}
        name={name}
        placeholder={placeholder}
        required={required}
        spellCheck={false}
        type={secret ? "password" : "text"}
      />
      {hint !== undefined && (
        <span className="hint" id={`company-${name}`}>
          {hint}
        </span>
      )}
    </label>
  );
}

// What is typed here goes to the server, and the secret never comes back.
function ProviderDialog({
  onClose,
  onDone,
  view,
}: {
  onClose: () => void;
  onDone: (now: CompanySignIn) => void;
  view: CompanySignIn;
}): ReactNode {
  const { callback, connected } = view;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (
    event: SyntheticEvent<HTMLFormElement>
  ): Promise<void> => {
    event.preventDefault();
    if (busy) {
      return;
    }
    const typed = new FormData(event.currentTarget);
    const text = (name: string): string => {
      const value = typed.get(name);
      return typeof value === "string" ? value.trim() : "";
    };
    const clientSecret = text("secret");
    setBusy(true);
    setError("");
    try {
      onDone(
        await call("connectCompanySignIn", {
          clientId: text("client"),
          issuer: text("issuer"),
          ...(clientSecret === "" ? {} : { clientSecret }),
        })
      );
    } catch (error_) {
      setError(message(error_));
      setBusy(false);
    }
  };
  return (
    <Modal
      onClose={onClose}
      title={
        connected === undefined
          ? L("ui.companySignIn.connectTitle")
          : L("ui.companySignIn.changeTitle")
      }
    >
      <form
        onSubmit={(event) => {
          submit(event).catch(failed);
        }}
      >
        <p className="muted small">{L("ui.companySignIn.steps")}</p>
        <label className="field">
          <span className="field__label">{L("ui.connections.callback")}</span>
          <input
            onFocus={(event) => {
              event.target.select();
            }}
            readOnly
            value={callback}
          />
        </label>
        <Field
          autoFocus
          hint={L("ui.companySignIn.issuerHint")}
          label={L("ui.companySignIn.issuer")}
          max={COMPANY_LIMITS.issuer}
          name="issuer"
          placeholder="https://accounts.google.com"
          value={connected?.issuer}
        />
        <Field
          label={L("ui.connections.appId")}
          max={COMPANY_LIMITS.clientId}
          name="client"
          value={connected?.clientId}
        />
        <Field
          hint={
            connected?.hasSecret === true
              ? L("ui.companySignIn.secretKept")
              : L("ui.companySignIn.secretHint")
          }
          label={L("ui.connections.appSecret")}
          max={COMPANY_LIMITS.secret}
          name="secret"
          required={false}
          secret
        />
        {connected !== undefined && connected.linked > 0 && (
          <p className="note">
            {L("ui.companySignIn.changeUnlinks", { n: connected.linked })}
          </p>
        )}
        {error !== "" && (
          <p className="field__error" role="alert">
            {error}
          </p>
        )}
        <footer className="modal__foot row--wrap">
          <span className="grow" />
          <button
            className="btn btn--primary btn--sm"
            disabled={busy}
            type="submit"
          >
            {busy ? L("ui.connections.connecting") : L("ui.companySignIn.go")}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

function Provider({
  connected,
  onChange,
  onOff,
}: {
  connected: Connected;
  onChange: () => void;
  onOff: () => void;
}): ReactNode {
  return (
    <div className="key-row company-sign-in" data-testid="company-provider">
      <Icon name="key" />
      <div className="grow">
        <strong>{new URL(connected.issuer).host}</strong>
        <p className="muted small">
          {L("ui.companySignIn.since", { date: dateOf(connected.at) })}
          {" · "}
          {L("ui.companySignIn.linkedCount", { n: connected.linked })}
        </p>
      </div>
      <div className="row row--wrap">
        <button className="btn btn--sm" onClick={onChange} type="button">
          {L("ui.companySignIn.change")}
        </button>
        <button className="btn btn--sm" onClick={onOff} type="button">
          {L("ui.companySignIn.turnOff")}
        </button>
      </div>
    </div>
  );
}

async function turnOff(linked: number): Promise<void> {
  const sure = await confirmDialog({
    body: L("ui.companySignIn.turnOffBody", { n: linked }),
    confirm: L("ui.companySignIn.turnOff"),
    danger: true,
    title: L("ui.companySignIn.turnOffTitle"),
  });
  if (sure) {
    await call("disconnectCompanySignIn");
  }
}

export function CompanySignInCard(): ReactNode {
  const [view, setView, retry] = useRead(askSettings);
  const [open, setOpen] = useState(false);
  const connected = view?.connected;
  return (
    <Card
      action={
        view !== undefined && connected === undefined ? (
          <button
            className="btn btn--sm"
            onClick={() => {
              setOpen(true);
            }}
            type="button"
          >
            {L("ui.companySignIn.connect")}
          </button>
        ) : undefined
      }
      lead={L("ui.companySignIn.lead")}
      title={L("ui.companySignIn.title")}
    >
      {retry !== undefined && <LoadFailed retry={retry} />}
      {view === undefined && retry === undefined && (
        <p className="muted small" role="status">
          {L("ui.account.loading")}
        </p>
      )}
      {connected !== undefined && (
        <Provider
          connected={connected}
          onChange={() => {
            setOpen(true);
          }}
          onOff={() => {
            turnOff(connected.linked).catch(failed);
          }}
        />
      )}
      {view !== undefined && open && (
        <ProviderDialog
          onClose={() => {
            setOpen(false);
          }}
          onDone={(now) => {
            setView(now);
            setOpen(false);
            toast(L("ui.companySignIn.done"), undefined, "ok");
          }}
          view={view}
        />
      )}
    </Card>
  );
}

// ---------- my own ----------

function mineWords({ linked }: MyCompanyAccount): string {
  if (linked === undefined) {
    return hasServers()
      ? L("ui.companySignIn.mineInBrowser")
      : L("ui.companySignIn.mineNone");
  }
  const date = dateOf(linked.at);
  return linked.account === undefined
    ? L("ui.companySignIn.mineUnnamed", { date })
    : L("ui.companySignIn.mine", { account: linked.account, date });
}

async function link(): Promise<void> {
  const { path } = await call("linkCompanyAccount");
  window.location.assign(`${path}&lang=${lang()}`);
}

async function unlink(): Promise<void> {
  await call("unlinkCompanyAccount");
  toast(L("ui.companySignIn.unlinked"), undefined, "ok");
}

// The provider's page is another site: this browser goes there and comes back.
// The desktop app has no way back, so it only says where to do it.
export function MyCompanyAccountRow(): ReactNode {
  const [mine] = useRead(askMine);
  const [busy, setBusy] = useState(false);
  if (mine?.offered !== true) {
    return null;
  }
  const during = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      failed(error);
    }
    setBusy(false);
  };
  const { linked } = mine;
  return (
    <div className="key-row company-sign-in" data-testid="my-company-account">
      <Icon name="key" />
      <div className="grow">
        <strong>{L("ui.companySignIn.mineTitle")}</strong>
        <p className="muted small">{mineWords(mine)}</p>
      </div>
      {(linked !== undefined || !hasServers()) && (
        <button
          className="btn btn--sm"
          disabled={busy}
          onClick={() => {
            void during(linked === undefined ? link : unlink);
          }}
          type="button"
        >
          {linked === undefined
            ? L("ui.companySignIn.link")
            : L("ui.companySignIn.unlink")}
        </button>
      )}
    </div>
  );
}
