// Signing in to a subscription (docs/adr/0012), in three steps with no
// terminal: a name for the account, the provider's own page in another tab,
// and the code that page gives, which goes to the provider's own program on
// the server and is kept nowhere else.
import { useEffect, useId, useState } from "react";
import type { ReactNode, SyntheticEvent } from "react";

import { ACCOUNT_NAME, PLANS, SIGN_IN_CODE } from "../../../shared/ai-accounts";
import type {
  AiAccount,
  AiSignIn,
  PlanProvider,
} from "../../../shared/ai-accounts";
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

const reasonOf = (reason: "missing" | "refused" | "expired"): string =>
  ({
    expired: L("ui.aiAccounts.expired"),
    missing: L("ui.aiAccounts.missing"),
    refused: L("ui.aiAccounts.refused"),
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
const Rules = (): ReactNode => (
  <p className="ai-accounts__rules small">{L("ui.aiAccounts.rules")}</p>
);

function NameStep({
  onClose,
  onStarted,
  provider,
}: {
  onClose: () => void;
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
      <Rules />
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
          placeholder={L("ui.aiAccounts.nameExample")}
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
      <a
        autoFocus
        className="btn btn--sm"
        href={url}
        rel="noreferrer"
        target="_blank"
      >
        {L("ui.aiAccounts.open")} <Icon name="link" size={12} />
      </a>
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

// Where the sign-in stands, read again while it can change on its own.
function useSignIn(
  start: Current | null,
  finishing: boolean
): [Current | null, (next: Current | null) => void] {
  const [current, setCurrent] = useState(start);
  const id = current?.id;
  const attempt = current?.signIn.attempt;
  const still = finishing || current?.signIn.state === "failed";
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
  provider,
}: {
  // Signing in again to this one, already started. Unset: a new account.
  account?: { of: AiAccount; signIn: AiSignIn };
  onClose: () => void;
  provider: PlanProvider;
}): ReactNode {
  const [finishing, setFinishing] = useState(false);
  const [current, setCurrent] = useSignIn(
    account === undefined
      ? null
      : { id: account.of.id, signIn: account.signIn },
    finishing
  );
  const finish = async (
    id: string,
    attempt: string,
    code: string
  ): Promise<void> => {
    setFinishing(true);
    try {
      await call("finishAiAccount", { attempt, code, id });
      toast(L("ui.aiAccounts.connected"), undefined, "ok");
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
      {account !== undefined && <Rules />}
      {current === null && (
        <NameStep
          onClose={onClose}
          onStarted={setCurrent}
          provider={provider}
        />
      )}
      {signIn?.state === "preparing" && (
        <>
          <p role="status">
            {L("ui.aiAccounts.preparing", {
              program: PLANS[provider].program,
            })}
          </p>
          <p className="muted small">{L("ui.aiAccounts.preparingHint")}</p>
          <Foot onClose={leave} />
        </>
      )}
      {current !== null && signIn?.state === "waiting" && (
        <CodeStep
          busy={finishing}
          key={signIn.attempt}
          onClose={leave}
          onCode={(code) => {
            finish(current.id, signIn.attempt, code).catch(failed);
          }}
          url={signIn.url}
        />
      )}
      {current !== null && signIn?.state === "failed" && (
        <>
          <p className="note note--error" role="alert">
            {current.said ?? reasonOf(signIn.reason)}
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
