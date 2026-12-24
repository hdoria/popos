// Adding an account an agent answers through, from one button: first what kind,
// a subscription (docs/adr/0012) or a provider's key (AiKeyDialog.tsx). A
// subscription starts at once under a name made from the plan and the person,
// and its sign-in is the provider's own page in another tab, with no terminal.
// Claude's page gives a code to bring back here, which goes to the provider's
// own program on the server and is kept nowhere else. ChatGPT's and Grok's ask
// for the one shown here. Signing in again to an account goes the same way.
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";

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
import type { KeyProvider } from "../../../shared/ai-providers";
import { L } from "../../../shared/lang";
import { ENGINE_LOGOS } from "../engine-logos";
import { call } from "../rpc";
import { toast, useStore, youPerson } from "../store";
import { KeyForm, keyTitle } from "./AiKeyDialog";
import { message } from "./Invite";
import { Modal } from "./Modal";
import { Icon } from "./ui";

const POLL_MS = 1500;
// How long a status waits before its words show, so they are heard.
const SPEAK_MS = 100;
// "Claude de Ana", then "Claude de Ana 2" up to this many.
const NAME_TRIES = 9;

interface Current {
  id: string;
  signIn: AiSignIn;
  // Why the server didn't take the code, in its words.
  said?: string;
}

// What the dialog shows. plan: the account `name` is being made, or signed in
// to once `current` (useSignIn) says how. refused: why it could not be made.
type Step =
  | { kind: "choose" }
  | { kind: "key" }
  | { kind: "plan"; provider: PlanProvider; name: string }
  | { kind: "refused"; provider: PlanProvider; said: string };

const LOOKS: Record<
  PlanProvider,
  {
    logo: { hex: string; path: string } | undefined;
    rule: () => string;
    rules: () => string;
    // What may be in the way at a page that takes a code.
    pageHint: (() => string) | undefined;
  }
> = {
  anthropic: {
    logo: ENGINE_LOGOS.claude,
    pageHint: undefined,
    rule: () => L("ui.aiAccounts.rule"),
    rules: () => L("ui.aiAccounts.rules"),
  },
  openai: {
    logo: ENGINE_LOGOS.codex,
    pageHint: () => L("ui.aiAccounts.deviceHint"),
    rule: () => L("ui.aiAccounts.ruleOpenai"),
    rules: () => L("ui.aiAccounts.rulesOpenai"),
  },
  // No mark of xAI's has a license we could confirm (engine-logos.ts).
  xai: {
    logo: undefined,
    pageHint: () => L("ui.aiAccounts.deviceHintXai"),
    rule: () => L("ui.aiAccounts.ruleXai"),
    rules: () => L("ui.aiAccounts.rulesXai"),
  },
};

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

// The names to try, in order. Names are the installation's, so someone else's
// account may hold one this person can't see.
function namesFor(
  provider: PlanProvider,
  person: string
): [string, ...string[]] {
  const first = person.trim().split(/\s+/u)[0]?.slice(0, 20) ?? "";
  const plan = PLANS[provider].name;
  const base = (
    first === "" ? plan : L("ui.aiAccounts.autoName", { person: first, plan })
  ).slice(0, ACCOUNT_NAME.max - 2);
  return [
    base,
    ...Array.from(
      { length: NAME_TRIES - 1 },
      (_, i) => `${base} ${String(i + 2)}`
    ),
  ];
}

// The server says a name is taken with the name in it, in any language, and no
// other refusal of a new account names it.
const takenName = (error: unknown, name: string): boolean =>
  message(error).includes(name);

// A new account under the first of the names no one has.
async function connectAs(
  provider: PlanProvider,
  [name, ...rest]: [string, ...string[]],
  trying: (name: string) => void
): Promise<Current> {
  trying(name);
  try {
    return await call("connectAiAccount", { name, provider });
  } catch (error) {
    const [next, ...after] = rest;
    if (next === undefined || !takenName(error, name)) {
      throw error;
    }
    return await connectAs(provider, [next, ...after], trying);
  }
}

function Mark({ provider }: { provider: PlanProvider }): ReactNode {
  const { logo } = LOOKS[provider];
  return (
    <span
      aria-hidden
      className={`catalog__logo ${logo === undefined ? "ai-accounts__ink" : ""}`}
      style={logo === undefined ? undefined : { background: `#${logo.hex}` }}
    >
      {logo === undefined ? (
        <b>{PLANS[provider].name[0]}</b>
      ) : (
        <svg fill="currentColor" height={20} viewBox="0 0 24 24" width={20}>
          <path d={logo.path} />
        </svg>
      )}
    </span>
  );
}

function Foot({
  busy = false,
  children,
  onBack,
  onClose,
}: {
  // Going back waits for this to end.
  busy?: boolean;
  children?: ReactNode;
  onBack?: () => void;
  onClose: () => void;
}): ReactNode {
  return (
    <footer className="modal__foot row--wrap">
      {onBack !== undefined && (
        <button
          className="btn btn--ghost btn--sm"
          disabled={busy}
          onClick={onBack}
          type="button"
        >
          <Icon name="back" size={14} /> {L("ui.connections.back")}
        </button>
      )}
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

// A live region is heard when its words change, not when it comes with them
// already in, so they show a moment after it does.
function Status({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}): ReactNode {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setShown(true);
    }, SPEAK_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  return (
    <p className={className} role="status">
      <span style={shown ? undefined : { visibility: "hidden" }}>
        {children}
      </span>
    </p>
  );
}

// Said before every sign-in, the first and the next ones: one line, and the
// whole of it on asking. `focus`: the screen has no other control to take the
// focus, so its first one does, here.
function Rules({
  focus = false,
  provider,
}: {
  focus?: boolean;
  provider: PlanProvider;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const whole = useId();
  const more = useRef<HTMLButtonElement>(null);
  const look = LOOKS[provider];
  useEffect(() => {
    if (focus) {
      more.current?.focus();
    }
  }, [focus]);
  return (
    <div className="ai-accounts__rules small">
      <p className="ai-accounts__rule">
        <span>{look.rule()}</span>
        <button
          aria-controls={whole}
          aria-expanded={open}
          className="icon-btn icon-btn--sm"
          onClick={() => {
            setOpen(!open);
          }}
          ref={more}
          title={L("ui.aiAccounts.rulesMore")}
          type="button"
        >
          <Icon name="info" size={14} />
          <span className="sr-only">{L("ui.aiAccounts.rulesMore")}</span>
        </button>
      </p>
      <p hidden={!open} id={whole}>
        {look.rules()}
      </p>
    </div>
  );
}

function Choose({
  keys,
  onClose,
  onPick,
}: {
  keys: boolean;
  onClose: () => void;
  onPick: (step: { kind: "key" } | PlanProvider) => void;
}): ReactNode {
  return (
    <>
      <ul className="ai-accounts__kinds">
        {PLAN_PROVIDERS.map((p, i) => (
          <li key={p}>
            <button
              autoFocus={i === 0}
              className="ai-accounts__kind"
              onClick={() => {
                onPick(p);
              }}
              type="button"
            >
              <Mark provider={p} />
              <span className="catalog__text">
                <strong>{PLANS[p].name}</strong>
                <span className="muted small">
                  {L("ui.aiAccounts.kindPlan", {
                    company: AI_CATALOG[p].name,
                    program: PLANS[p].program,
                  })}
                </span>
              </span>
              <Icon name="chevron" size={14} />
            </button>
          </li>
        ))}
        {keys && (
          <li>
            <button
              className="ai-accounts__kind"
              onClick={() => {
                onPick({ kind: "key" });
              }}
              type="button"
            >
              <span aria-hidden className="catalog__logo catalog__logo--own">
                <Icon name="key" size={18} />
              </span>
              <span className="catalog__text">
                <strong>{L("ui.aiProviders.key")}</strong>
                <span className="muted small">
                  {L("ui.aiAccounts.kindKey")}
                </span>
              </span>
              <Icon name="chevron" size={14} />
            </button>
          </li>
        )}
      </ul>
      <Foot onClose={onClose} />
    </>
  );
}

function useCopy(text: string): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      toast(L("ui.harnessKeys.couldntCopySelectTheText"));
    }
  };
  return [
    copied,
    () => {
      copy().catch(failed);
    },
  ];
}

// The provider's page, opened by the person's own click so no browser takes it
// for a pop-up, or its address to open elsewhere.
function Go({
  provider,
  url,
}: {
  provider: PlanProvider;
  url: string;
}): ReactNode {
  const [copied, copy] = useCopy(url);
  return (
    <p className="ai-accounts__go">
      <a
        autoFocus
        className="btn btn--primary btn--lg"
        href={url}
        rel="noreferrer"
        target="_blank"
      >
        {L("ui.aiAccounts.signInWith", { plan: PLANS[provider].name })}{" "}
        <Icon name="link" size={14} />
      </a>
      <button className="btn btn--lg" onClick={copy} type="button">
        <Icon name={copied ? "check" : "copy"} size={14} />{" "}
        {copied ? L("ui.aiAccounts.linkCopied") : L("ui.aiAccounts.copyLink")}
      </button>
    </p>
  );
}

// The page asks for this code, and the program on the server hears from it.
function DeviceCode({
  code,
  provider,
}: {
  code: string;
  provider: PlanProvider;
}): ReactNode {
  const [copied, copy] = useCopy(code);
  const hint = LOOKS[provider].pageHint;
  return (
    <>
      <p className="ai-accounts__code">
        <span className="field__label">{L("ui.aiAccounts.userCode")}</span>
        <code>{code}</code>
        <button className="btn btn--sm" onClick={copy} type="button">
          <Icon name={copied ? "check" : "copy"} size={14} />{" "}
          {copied ? L("ui.harnessKeys.copied") : L("ui.harnessKeys.copy")}
        </button>
      </p>
      {hint !== undefined && <p className="hint">{hint()}</p>}
      <Status className="muted small">{L("ui.aiAccounts.waiting")}</Status>
    </>
  );
}

function Waiting({
  busy,
  foot,
  onCode,
  provider,
  shownAs,
  url,
  userCode,
}: {
  busy: boolean;
  foot: (submit?: ReactNode) => ReactNode;
  onCode: (code: string) => void;
  provider: PlanProvider;
  shownAs: ReactNode;
  url: string;
  userCode: string | undefined;
}): ReactNode {
  const [code, setCode] = useState("");
  if (userCode !== undefined) {
    return (
      <>
        <p>{L("ui.aiAccounts.deviceLead")}</p>
        <Go provider={provider} url={url} />
        <DeviceCode code={userCode} provider={provider} />
        {shownAs}
        {foot()}
      </>
    );
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (code.trim() !== "" && !busy) {
          onCode(code.trim());
        }
      }}
    >
      <p>{L("ui.aiAccounts.codeLead")}</p>
      <Go provider={provider} url={url} />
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
          type="text"
          value={code}
        />
      </label>
      {shownAs}
      {foot(
        <button
          className="btn btn--primary btn--sm"
          disabled={busy || code.trim() === ""}
          type="submit"
        >
          {busy ? L("ui.aiAccounts.finishing") : L("ui.aiAccounts.finish")}
        </button>
      )}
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

const Retry = ({
  busy = false,
  onClick,
}: {
  busy?: boolean;
  onClick: () => void;
}): ReactNode => (
  <button
    autoFocus
    className="btn btn--primary btn--sm"
    disabled={busy}
    onClick={onClick}
    type="button"
  >
    {L("ui.aiAccounts.retry")}
  </button>
);

const titleOf = (step: Step, again: AiAccount | undefined): string => {
  if (again !== undefined) {
    return L("ui.aiAccounts.againTitle", { name: again.name });
  }
  if (step.kind === "plan" || step.kind === "refused") {
    return L("ui.aiAccounts.connectTitle", { plan: PLANS[step.provider].name });
  }
  return step.kind === "key"
    ? keyTitle(undefined)
    : L("ui.aiAccounts.addTitle");
};

function PlanStep({
  again,
  current,
  finishing,
  foot,
  onCode,
  provider,
  retrying,
  shownAs: name,
}: {
  again: (id: string) => void;
  current: Current | null;
  finishing: boolean;
  foot: (submit?: ReactNode) => ReactNode;
  onCode: (id: string, attempt: string, code: string) => void;
  provider: PlanProvider;
  retrying: boolean;
  // The name a new account is made under.
  shownAs: string | undefined;
}): ReactNode {
  const signIn = current?.signIn;
  const shownAs =
    name === undefined ? null : (
      <p className="muted small">
        {L("ui.aiAccounts.shownAs", { name })} {L("ui.aiAccounts.startsYours")}
      </p>
    );
  if (
    current === null ||
    signIn === undefined ||
    signIn.state === "preparing"
  ) {
    return (
      <>
        <Rules focus provider={provider} />
        <Status>
          {L("ui.aiAccounts.preparing", { program: PLANS[provider].program })}
        </Status>
        <p className="muted small">
          {L("ui.aiAccounts.preparingHint", {
            company: AI_CATALOG[provider].name,
          })}
        </p>
        {shownAs}
        {foot()}
      </>
    );
  }
  if (signIn.state === "waiting") {
    return (
      <>
        <Rules provider={provider} />
        <Waiting
          busy={finishing}
          foot={foot}
          key={signIn.attempt}
          onCode={(code) => {
            onCode(current.id, signIn.attempt, code);
          }}
          provider={provider}
          shownAs={shownAs}
          url={signIn.url}
          userCode={signIn.userCode}
        />
      </>
    );
  }
  if (signIn.state === "failed") {
    return (
      <>
        <Rules provider={provider} />
        <p className="note note--error" role="alert">
          {current.said ?? reasonOf(signIn.reason, provider)}
        </p>
        {foot(
          <Retry
            busy={retrying}
            onClick={() => {
              again(current.id);
            }}
          />
        )}
      </>
    );
  }
  return null;
}

export function AiAccountDialog({
  account,
  keys,
  onClose,
}: {
  // Signing in again to this one, already started. Unset: a new account.
  account?: { of: AiAccount; signIn: AiSignIn };
  // The providers a key may still be added for, by whoever may add one.
  keys?: readonly KeyProvider[];
  onClose: () => void;
}): ReactNode {
  const person = useStore((s) => youPerson(s)?.name ?? s.me.name);
  const [step, setStep] = useState<Step>(
    account === undefined
      ? { kind: "choose" }
      : { kind: "plan", name: account.of.name, provider: account.of.provider }
  );
  const [finishing, setFinishing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [current, setCurrent] = useSignIn(
    account === undefined
      ? null
      : { id: account.of.id, signIn: account.signIn },
    finishing
  );
  // Which making of an account, or new attempt at one, the dialog still waits
  // for: one it left, by going back or closing, goes as soon as it comes.
  const making = useRef(0);
  const done = current?.signIn.state === "done";
  useEffect(() => {
    if (done) {
      connected();
      onClose();
    }
  }, [done, onClose]);
  // The attempt this dialog last ended, so ending it twice asks the server once.
  const dropped = useRef<string | null>(null);
  // A new account no one signed in to goes with its attempt (the server's
  // cancel), and its name with it. The dialog lets go of the sign-in before
  // the server answers, so nothing reads it again meanwhile.
  const cancel = async (): Promise<void> => {
    making.current += 1;
    setCurrent(null);
    if (current === null || dropped.current === current.signIn.attempt) {
      return;
    }
    const { attempt } = current.signIn;
    dropped.current = attempt;
    await call("cancelAiAccount", { attempt, id: current.id });
  };
  const leave = (): void => {
    cancel().catch(failed);
    onClose();
  };
  // The account it went back from, on its way out: its name is free after it.
  const leaving = useRef(Promise.resolve());
  const back = (): void => {
    setStep({ kind: "choose" });
    const before = leaving.current;
    const ending = cancel().catch(failed);
    leaving.current = (async () => {
      await before;
      await ending;
    })();
  };
  const make = async (provider: PlanProvider): Promise<void> => {
    making.current += 1;
    setCurrent(null);
    const mine = making.current;
    const still = (): boolean => making.current === mine;
    const names = namesFor(provider, person);
    setStep({ kind: "plan", name: names[0], provider });
    await leaving.current;
    if (!still()) {
      return;
    }
    try {
      const made = await connectAs(provider, names, (name) => {
        if (still()) {
          setStep({ kind: "plan", name, provider });
        }
      });
      if (still()) {
        setCurrent(made);
      } else {
        const { attempt } = made.signIn;
        await call("cancelAiAccount", { attempt, id: made.id });
      }
    } catch (error) {
      if (still()) {
        setStep({ kind: "refused", provider, said: message(error) });
      }
    }
  };
  const finish = async (
    provider: PlanProvider,
    id: string,
    attempt: string,
    code: string
  ): Promise<void> => {
    const mine = making.current;
    setFinishing(true);
    try {
      const signed = await call("finishAiAccount", { attempt, code, id });
      // Said even to whoever closed the dialog meanwhile: a code already given
      // is not taken back.
      connected({ provider, ...signed });
      if (making.current === mine) {
        onClose();
      }
    } catch (error) {
      if (making.current === mine) {
        setCurrent({ id, said: message(error), signIn: ended(attempt) });
      }
    }
    setFinishing(false);
  };
  const again = async (id: string): Promise<void> => {
    const mine = making.current;
    setRetrying(true);
    try {
      const signIn = await call("signInAiAccount", { id });
      if (making.current === mine) {
        setCurrent({ id, signIn });
      } else {
        await call("cancelAiAccount", { attempt: signIn.attempt, id });
      }
    } catch (error) {
      if (making.current === mine) {
        failed(error);
      }
    }
    setRetrying(false);
  };
  const onBack = account === undefined ? back : undefined;
  const foot = (submit?: ReactNode): ReactNode => (
    <Foot busy={finishing} onBack={onBack} onClose={leave}>
      {submit}
    </Foot>
  );
  return (
    <Modal onClose={leave} title={titleOf(step, account?.of)}>
      {step.kind === "choose" && (
        <Choose
          keys={keys !== undefined && keys.length > 0}
          onClose={leave}
          onPick={(picked) => {
            if (typeof picked === "string") {
              make(picked).catch(failed);
            } else {
              setStep(picked);
            }
          }}
        />
      )}
      {step.kind === "key" && (
        <KeyForm
          onBack={() => {
            setStep({ kind: "choose" });
          }}
          onClose={leave}
          provider={undefined}
          providers={keys ?? []}
        />
      )}
      {step.kind === "plan" && (
        <PlanStep
          again={(id) => {
            again(id).catch(failed);
          }}
          current={current}
          finishing={finishing}
          foot={foot}
          onCode={(id, attempt, code) => {
            finish(step.provider, id, attempt, code).catch(failed);
          }}
          provider={step.provider}
          retrying={retrying}
          shownAs={account === undefined ? step.name : undefined}
        />
      )}
      {step.kind === "refused" && (
        <>
          <Rules provider={step.provider} />
          <p className="note note--error" role="alert">
            {step.said}
          </p>
          {foot(
            <Retry
              onClick={() => {
                make(step.provider).catch(failed);
              }}
            />
          )}
        </>
      )}
    </Modal>
  );
}
