// Signing in to a subscription (docs/adr/0012), with no terminal: whose plan
// it is and a name for the account, then the provider's own page in another
// tab. Claude's page gives a code to bring back here, which goes to the
// provider's own program on the server and is kept nowhere else. ChatGPT's and
// Grok's ask for the one shown here.
import { useEffect, useId, useState } from "react";
import type { ReactNode, SyntheticEvent } from "react";

import {
  ACCOUNT_NAME,
  ofCompany,
  PLAN_PROVIDERS,
  PLANS,
  SIGN_IN_CODE,
} from "../../../shared/ai-accounts";
import type {
  AiAccount,
  AiSignIn,
  PlanProvider,
  SignInFailure,
} from "../../../shared/ai-accounts";
import { AI_CATALOG } from "../../../shared/ai-providers";
import { L } from "../../../shared/lang";
import { call } from "../rpc";
import { toast } from "../store";
import { message } from "./Invite";
import { Modal } from "./Modal";
import { Icon } from "./ui";

const POLL_MS = 1500;

interface Current {
  id: string;
  signIn: AiSignIn;
  // Why the server didn't take the code, in its words.
  said?: string;
}

const ended = (attempt: string): AiSignIn => ({
  attempt,
  reason: "expired",
  state: "failed",
});

const failed = (e: unknown): void => {
  toast(message(e));
};

const connected = (a?: Parameters<typeof ofCompany>[0]): void => {
  const more =
    a !== undefined && ofCompany(a) ? ` ${L("ui.aiAccounts.company")}` : "";
  toast(`${L("ui.aiAccounts.connected")}${more}`, undefined, "ok");
};

const rulesOf = (provider: PlanProvider): string =>
  ({
    anthropic: L("ui.aiAccounts.rules"),
    openai: L("ui.aiAccounts.rulesOpenai"),
    xai: L("ui.aiAccounts.rulesXai"),
  })[provider];

// What may be in the way at a page that takes a code.
const pageHintOf = (provider: PlanProvider): string =>
  provider === "xai"
    ? L("ui.aiAccounts.deviceHintXai")
    : L("ui.aiAccounts.deviceHint");

const reasonOf = (reason: SignInFailure, provider: PlanProvider): string =>
  ({
    expired: L("ui.aiAccounts.expired"),
    declined: L("ui.aiAccounts.declined", {
      company: AI_CATALOG[provider].name,
    }),
    managed: L("ui.aiAccounts.managed"),
    missing: L("ui.aiAccounts.missing", { program: PLANS[provider].program }),
    refused: L("ui.aiAccounts.refused"),
    unsure: L("ui.aiAccounts.unsure"),
  })[reason];

function Foot({
  children,
  onClose,
}: {
  children?: ReactNode;
  onClose: () => void;
}): ReactNode {
  return (
    <footer className="modal__foot row--wrap">
      <span className="grow" />
      <button
        className="btn btn--ghost btn--sm"
        onClick={onClose}
        type="button"
      >
        {L("ui.dialogs.cancel")}
      </button>
      {children}
    </footer>
  );
}

// Said before every sign-in, the first and the next ones.
const Rules = ({ provider }: { provider: PlanProvider }): ReactNode => (
  <p className="ai-accounts__rules small">{rulesOf(provider)}</p>
);

function NameStep({
  onClose,
  onProvider,
  onStarted,
  provider,
}: {
  onClose: () => void;
  onProvider: (provider: PlanProvider) => void;
  onStarted: (current: Current) => void;
  provider: PlanProvider;
}): ReactNode {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const hint = useId();
  const start = async (e: SyntheticEvent): Promise<void> => {
    e.preventDefault();
    if (name.trim() === "" || busy) {
      return;
    }
    setBusy(true);
    try {
      onStarted(
        await call("connectAiAccount", { name: name.trim(), provider })
      );
    } catch (error_) {
      setError(message(error_));
      setBusy(false);
    }
  };
  return (
    <form
      onSubmit={(e) => {
        start(e).catch(failed);
      }}
    >
      <div
        aria-label={L("ui.aiAccounts.plan")}
        className="segmented segmented--wide"
        role="radiogroup"
      >
        {PLAN_PROVIDERS.map((p) => (
          <button
            aria-checked={p === provider}
            className={p === provider ? "is-active" : ""}
            disabled={busy}
            key={p}
            onClick={() => {
              onProvider(p);
            }}
            role="radio"
            type="button"
          >
            {PLANS[p].name}
          </button>
        ))}
      </div>
      <Rules provider={provider} />
      <p className="small">{L("ui.aiAccounts.startsYours")}</p>
      <label className="field">
        <span className="field__label">{L("ui.aiAccounts.name")}</span>
        <input
          aria-describedby={hint}
          autoComplete="off"
          autoFocus
          disabled={busy}
          maxLength={ACCOUNT_NAME.max}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
          placeholder={L("ui.aiAccounts.nameExample", {
            plan: PLANS[provider].name,
          })}
          value={name}
        />
        <span className="hint" id={hint}>
          {L("ui.aiAccounts.nameHint")}
        </span>
      </label>
      {error !== null && (
        <p className="field__error" role="alert">
          {error}
        </p>
      )}
      <Foot onClose={onClose}>
        <button
          className="btn btn--primary btn--sm"
          disabled={busy || name.trim() === ""}
          type="submit"
        >
          {L("ui.aiAccounts.next")}
        </button>
      </Foot>
    </form>
  );
}

function PreparingStep({
  onClose,
  provider,
}: {
  onClose: () => void;
  provider: PlanProvider;
}): ReactNode {
  return (
    <>
      <p role="status">
        {L("ui.aiAccounts.preparing", { program: PLANS[provider].program })}
      </p>
      <p className="muted small">
        {L("ui.aiAccounts.preparingHint", {
          company: AI_CATALOG[provider].name,
        })}
      </p>
      <Foot onClose={onClose} />
    </>
  );
}

function PageLink({ url }: { url: string }): ReactNode {
  return (
    <a
      autoFocus
      className="btn btn--sm"
      href={url}
      rel="noreferrer"
      target="_blank"
    >
      {L("ui.aiAccounts.open")} <Icon name="link" size={12} />
    </a>
  );
}

// The page asks for this code, and the program on the server hears from it.
function DeviceStep({
  code,
  onClose,
  provider,
  url,
}: {
  code: string;
  onClose: () => void;
  provider: PlanProvider;
  url: string;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      toast(L("ui.harnessKeys.couldntCopySelectTheText"));
    }
  };
  return (
    <>
      <ol className="ai-accounts__steps small">
        <li>{L("ui.aiAccounts.stepOpen", { host: new URL(url).host })}</li>
        <li>{L("ui.aiAccounts.stepType")}</li>
      </ol>
      <p className="ai-accounts__code">
        <code aria-label={L("ui.aiAccounts.userCode")}>{code}</code>
        <button
          className="btn btn--sm"
          onClick={() => {
            copy().catch(failed);
          }}
          type="button"
        >
          <Icon name={copied ? "check" : "copy"} size={14} />{" "}
          {copied ? L("ui.harnessKeys.copied") : L("ui.harnessKeys.copy")}
        </button>
      </p>
      <PageLink url={url} />
      <p className="hint">{pageHintOf(provider)}</p>
      <p className="muted small" role="status">
        {L("ui.aiAccounts.waiting")}
      </p>
      <Foot onClose={onClose} />
    </>
  );
}

function CodeStep({
  busy,
  onClose,
  onCode,
  url,
}: {
  busy: boolean;
  onClose: () => void;
  onCode: (code: string) => void;
  url: string;
}): ReactNode {
  const [code, setCode] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (code.trim() !== "" && !busy) {
          onCode(code.trim());
        }
      }}
    >
      <ol className="ai-accounts__steps small">
        <li>{L("ui.aiAccounts.stepOpen", { host: new URL(url).host })}</li>
        <li>{L("ui.aiAccounts.stepAllow")}</li>
        <li>{L("ui.aiAccounts.stepPaste")}</li>
      </ol>
      <PageLink url={url} />
      <label className="field">
        <span className="field__label">{L("ui.aiAccounts.code")}</span>
        <input
          autoComplete="off"
          disabled={busy}
          maxLength={SIGN_IN_CODE.max}
          onChange={(e) => {
            setCode(e.target.value);
          }}
          spellCheck={false}
          type="password"
          value={code}
        />
      </label>
      <Foot onClose={onClose}>
        <button
          className="btn btn--primary btn--sm"
          disabled={busy || code.trim() === ""}
          type="submit"
        >
          {busy ? L("ui.aiAccounts.finishing") : L("ui.aiAccounts.finish")}
        </button>
      </Foot>
    </form>
  );
}

const WaitingStep = ({
  onClose,
  provider,
  url,
  userCode,
  ...rest
}: Parameters<typeof CodeStep>[0] & {
  provider: PlanProvider;
  userCode: string | undefined;
}): ReactNode =>
  userCode === undefined ? (
    <CodeStep {...rest} onClose={onClose} url={url} />
  ) : (
    <DeviceStep
      code={userCode}
      onClose={onClose}
      provider={provider}
      url={url}
    />
  );

// Where the sign-in stands, read again while it can change on its own.
function useSignIn(
  start: Current | null,
  finishing: boolean
): [Current | null, (next: Current | null) => void] {
  const [current, setCurrent] = useState(start);
  const id = current?.id;
  const attempt = current?.signIn.attempt;
  const state = current?.signIn.state;
  const still = finishing || state === "failed" || state === "done";
  useEffect(() => {
    let live = !still;
    const read = async (): Promise<void> => {
      if (id === undefined || attempt === undefined || !live) {
        return;
      }
      const signIn = await call("aiAccountSignIn", { attempt, id });
      if (live) {
        setCurrent({ id, signIn: signIn ?? ended(attempt) });
      }
    };
    const timer = setInterval(() => {
      // Asked again soon: a reading that failed says nothing of the sign-in.
      read().catch(() => null);
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [attempt, id, still]);
  return [current, setCurrent];
}

export function AiAccountDialog({
  account,
  onClose,
}: {
  // Signing in again to this one, already started. Unset: a new account.
  account?: { of: AiAccount; signIn: AiSignIn };
  onClose: () => void;
}): ReactNode {
  const [provider, setProvider] = useState<PlanProvider>(
    account?.of.provider ?? "anthropic"
  );
  const [finishing, setFinishing] = useState(false);
  const [current, setCurrent] = useSignIn(
    account === undefined
      ? null
      : { id: account.of.id, signIn: account.signIn },
    finishing
  );
  const done = current?.signIn.state === "done";
  useEffect(() => {
    if (done) {
      connected();
      onClose();
    }
  }, [done, onClose]);
  const finish = async (
    id: string,
    attempt: string,
    code: string
  ): Promise<void> => {
    setFinishing(true);
    try {
      const signed = await call("finishAiAccount", { attempt, code, id });
      connected({ provider, ...signed });
      onClose();
    } catch (error) {
      setCurrent({ id, said: message(error), signIn: ended(attempt) });
    }
    setFinishing(false);
  };
  const again = async (id: string): Promise<void> => {
    setCurrent({ id, signIn: await call("signInAiAccount", { id }) });
  };
  const leave = (): void => {
    if (current !== null) {
      const { attempt } = current.signIn;
      call("cancelAiAccount", { attempt, id: current.id }).catch(failed);
    }
    onClose();
  };
  const signIn = current?.signIn;
  return (
    <Modal
      className="ai-accounts__dialog"
      onClose={leave}
      title={
        account === undefined
          ? L("ui.aiAccounts.connectTitle", { plan: PLANS[provider].name })
          : L("ui.aiAccounts.againTitle", { name: account.of.name })
      }
    >
      {account !== undefined && <Rules provider={provider} />}
      {current === null && (
        <NameStep
          onClose={onClose}
          onProvider={setProvider}
          onStarted={setCurrent}
          provider={provider}
        />
      )}
      {signIn?.state === "preparing" && (
        <PreparingStep onClose={leave} provider={provider} />
      )}
      {current !== null && signIn?.state === "waiting" && (
        <WaitingStep
          busy={finishing}
          key={signIn.attempt}
          onClose={leave}
          onCode={(code) => {
            finish(current.id, signIn.attempt, code).catch(failed);
          }}
          provider={provider}
          url={signIn.url}
          userCode={signIn.userCode}
        />
      )}
      {current !== null && signIn?.state === "failed" && (
        <>
          <p className="note note--error" role="alert">
            {current.said ?? reasonOf(signIn.reason, provider)}
          </p>
          <Foot onClose={leave}>
            <button
              autoFocus
              className="btn btn--primary btn--sm"
              onClick={() => {
                again(current.id).catch(failed);
              }}
              type="button"
            >
              {L("ui.aiAccounts.retry")}
            </button>
          </Foot>
        </>
      )}
    </Modal>
  );
}
