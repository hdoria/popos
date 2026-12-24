// The subscriptions of an installation (docs/adr/0012), beside its providers'
// keys (AiProviders.tsx): each account by the name it was given, whose it is,
// whom it answers, how it stands, what is left of its plan, signing in again,
// renaming and removing it. Only its own person signs in to it or lets it
// answer everyone, while they run the installation. After that they still see,
// rename and remove theirs.
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";

import { ACCOUNT_NAME, ofCompany, PLANS } from "../../../shared/ai-accounts";
import type {
  AiAccount,
  AiAudience,
  AiSignIn,
  PlanProvider,
} from "../../../shared/ai-accounts";
import { AI_CATALOG } from "../../../shared/ai-providers";
import { L, locale } from "../../../shared/lang";
import { call } from "../rpc";
import { toast, useStore } from "../store";
import { AiAccountDialog } from "./AiAccountDialog";
import { confirmDialog } from "./Dialogs";
import { message } from "./Invite";
import { Card } from "./Pages";

const failed = (e: unknown): void => {
  toast(message(e));
};

function stateOf(a: AiAccount): { label: string; tone: string } {
  if (a.signingIn) {
    return { label: L("ui.aiAccounts.signingIn"), tone: "tag" };
  }
  if (a.answers === "nobody") {
    return { label: L("ui.aiAccounts.paused"), tone: "tag" };
  }
  return {
    limited: { label: L("ui.aiAccounts.limited"), tone: "tag tag--warn" },
    ready: { label: L("ui.aiAccounts.ready"), tone: "tag tag--ok" },
    "signed-out": {
      label: L("ui.aiAccounts.signedOut"),
      tone: "tag tag--danger",
    },
  }[a.state];
}

const when = (at: number): string =>
  new Date(at).toLocaleString(locale(), {
    dateStyle: "short",
    timeStyle: "short",
  });

const percent = (used: number): string =>
  used.toLocaleString(locale(), {
    maximumFractionDigits: 0,
    style: "percent",
  });

// Its plan's windows, as they were at its last answer. One that renewed since
// says nothing.
function usageOf(a: AiAccount, now = Date.now()): string[] {
  const { fiveHour, sevenDay } = a.usage ?? {};
  return [
    ...(fiveHour !== undefined && fiveHour.resetsAt > now
      ? [
          L("ui.aiAccounts.usedSession", {
            used: percent(fiveHour.utilization),
            when: when(fiveHour.resetsAt),
          }),
        ]
      : []),
    ...(sevenDay !== undefined && sevenDay.resetsAt > now
      ? [
          L("ui.aiAccounts.usedWeek", {
            used: percent(sevenDay.utilization),
            when: when(sevenDay.resetsAt),
          }),
        ]
      : []),
  ];
}

function hintOf(a: AiAccount, runs: boolean): string | undefined {
  if (a.answers === "nobody") {
    return L("ui.aiAccounts.nobody", { person: a.owner });
  }
  if (a.state === "signed-out") {
    if (!runs) {
      return L("ui.aiAccounts.signedOutMember");
    }
    return a.mine
      ? L("ui.aiAccounts.signedOutHint")
      : L("ui.aiAccounts.signedOutOther", { person: a.owner });
  }
  if (a.state === "ready") {
    return undefined;
  }
  return a.until === undefined
    ? L("ui.aiAccounts.limitedHint")
    : L("ui.aiAccounts.limitedUntil", { when: when(a.until) });
}

const everyoneRule = (provider: PlanProvider): string =>
  ({
    anthropic: L("ui.aiAccounts.everyoneRule"),
    openai: L("ui.aiAccounts.everyoneRuleOpenai"),
    xai: L("ui.aiAccounts.everyoneRuleXai"),
  })[provider];

// Whom it answers. An administrator can bring someone else's back to them
// alone, never the other way: then there is nothing to choose, only to read.
function Audience({
  account: a,
  disabled,
  onPick,
  runs,
}: {
  account: AiAccount;
  disabled: boolean;
  runs: boolean;
  onPick: (audience: AiAudience) => void;
}): ReactNode {
  const id = useId();
  if (a.answers === "nobody") {
    return null;
  }
  const alone = a.mine
    ? L("ui.aiAccounts.onlyMe")
    : L("ui.aiAccounts.onlyPerson", { person: a.owner });
  if (a.answers === "owner" && !(a.mine && runs)) {
    return (
      <span className="ai-accounts__audience small">
        <span className="muted">{L("ui.aiAccounts.answers")}</span>
        <span>{alone}</span>
      </span>
    );
  }
  return (
    <span className="ai-accounts__audience small">
      <label className="muted" htmlFor={id}>
        {L("ui.aiAccounts.answers")}
        <span className="sr-only"> {a.name}</span>
      </label>
      <select
        className="truncate"
        disabled={disabled}
        id={id}
        onChange={(e) => {
          onPick(e.target.value === "everyone" ? "everyone" : "owner");
        }}
        value={a.answers}
      >
        <option value="owner">{alone}</option>
        <option value="everyone">{L("ui.aiAccounts.everyone")}</option>
      </select>
    </span>
  );
}

// Another name, typed where the name was. The server's refusal shows beside it.
function Rename({
  account: a,
  onDone,
}: {
  account: AiAccount;
  onDone: () => void;
}): ReactNode {
  const said = useId();
  const [name, setName] = useState(a.name);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      await call("renameAiAccount", { id: a.id, name: name.trim() });
      onDone();
    } catch (error) {
      setRefusal(message(error));
      setBusy(false);
    }
  };
  return (
    <form
      className="ai-accounts__rename"
      onSubmit={(e) => {
        e.preventDefault();
        save().catch(failed);
      }}
    >
      <input
        aria-describedby={refusal === null ? undefined : said}
        aria-invalid={refusal !== null}
        aria-label={L("ui.aiAccounts.newName", { name: a.name })}
        autoComplete="off"
        autoFocus
        maxLength={ACCOUNT_NAME.max}
        readOnly={busy}
        onChange={(e) => {
          setName(e.target.value);
          setRefusal(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            // A save already sent goes through: leaving now would hide it.
            if (!busy) {
              onDone();
            }
          }
        }}
        type="text"
        value={name}
      />
      <button
        className="btn btn--primary btn--sm"
        disabled={busy || name.trim() === ""}
        type="submit"
      >
        {L("ui.pages.save")}
      </button>
      <button
        className="btn btn--ghost btn--sm"
        disabled={busy}
        onClick={onDone}
        type="button"
      >
        {L("ui.dialogs.cancel")}
      </button>
      {refusal !== null && (
        <span className="note note--error small" id={said} role="alert">
          {refusal}
        </span>
      )}
    </form>
  );
}

// `onSignIn`: left out for whoever no longer runs the installation.
function Account({
  account: a,
  onSignIn,
}: {
  account: AiAccount;
  onSignIn?: (signIn: AiSignIn) => void;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState(false);
  // Back on the button once the name is no longer being typed.
  const back = useRef(false);
  const run = async (work: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      failed(error);
    }
    setBusy(false);
  };
  const remove = async (): Promise<void> => {
    const sure = await confirmDialog({
      body: L("ui.aiAccounts.removeBody", { name: a.name }),
      confirm: L("ui.aiAccounts.remove"),
      danger: true,
      title: L("ui.aiAccounts.removeTitle", { name: a.name }),
    });
    if (sure) {
      await run(async () => {
        await call("removeAiAccount", { id: a.id });
      });
    }
  };
  const pick = async (audience: AiAudience): Promise<void> => {
    const sure =
      audience === "owner" ||
      (await confirmDialog({
        body: L("ui.aiAccounts.everyoneBody", {
          company: AI_CATALOG[a.provider].name,
          rule: everyoneRule(a.provider),
        }),
        confirm: L("ui.aiAccounts.everyoneConfirm"),
        danger: true,
        title: L("ui.aiAccounts.everyoneTitle", { name: a.name }),
      }));
    if (sure) {
      await run(async () => {
        await call("setAiAccountAudience", { audience, id: a.id });
      });
    }
  };
  const state = stateOf(a);
  const runs = onSignIn !== undefined;
  const hint = hintOf(a, runs);
  const details = [
    a.mine
      ? L("ui.aiAccounts.yours")
      : L("ui.aiAccounts.of", { person: a.owner }),
    `${PLANS[a.provider].name}${a.plan === undefined ? "" : ` ${a.plan}`}`,
    ...(a.agents > 0 ? [L("ui.aiProviders.usedBy", { n: a.agents })] : []),
  ].join(" · ");
  const named = <span className="sr-only"> {a.name}</span>;
  return (
    <div className="table__row people-roles__role-row" data-account={a.name}>
      <div className="person-row__who grow">
        {renaming ? (
          <Rename
            account={a}
            onDone={() => {
              back.current = true;
              setRenaming(false);
            }}
          />
        ) : (
          <strong>{a.name}</strong>
        )}
        <span className="muted small">{details}</span>
        {usageOf(a).map((line) => (
          <span className="muted small" key={line}>
            {line}
          </span>
        ))}
        {hint !== undefined && <span className="small">{hint}</span>}
        {ofCompany(a) && (
          <span className="small">{L("ui.aiAccounts.company")}</span>
        )}
        <Audience
          account={a}
          disabled={busy}
          onPick={(audience) => {
            pick(audience).catch(failed);
          }}
          runs={runs}
        />
      </div>
      <div className="people-roles__actions">
        <span className={state.tone}>{state.label}</span>
        {a.mine && onSignIn !== undefined && a.state === "signed-out" && (
          <button
            className="btn btn--sm"
            disabled={busy}
            onClick={() => {
              run(async () => {
                onSignIn(await call("signInAiAccount", { id: a.id }));
              }).catch(failed);
            }}
            type="button"
          >
            {L("ui.aiAccounts.signIn")}
            {named}
          </button>
        )}
        {!renaming && (
          <button
            className="btn btn--ghost btn--sm"
            disabled={busy}
            onClick={() => {
              setRenaming(true);
            }}
            ref={(button) => {
              if (button !== null && back.current) {
                back.current = false;
                button.focus();
              }
            }}
            type="button"
          >
            {L("ui.aiAccounts.rename")}
            {named}
          </button>
        )}
        <button
          className="btn btn--ghost btn--sm"
          disabled={busy}
          onClick={() => {
            remove().catch(failed);
          }}
          type="button"
        >
          {L("ui.aiAccounts.remove")}
          {named}
        </button>
      </div>
    </div>
  );
}

// The installation's subscriptions, in the card of every account (AiProviders.tsx).
export function AiAccountList({
  accounts,
}: {
  accounts: readonly AiAccount[];
}): ReactNode {
  const [again, setAgain] = useState<{
    of: AiAccount;
    signIn: AiSignIn;
  } | null>(null);
  return (
    <>
      <div className="table">
        {accounts.map((a) => (
          <Account
            account={a}
            key={a.id}
            onSignIn={(signIn) => {
              setAgain({ of: a, signIn });
            }}
          />
        ))}
      </div>
      {again !== null && (
        <AiAccountDialog
          account={again}
          onClose={() => {
            setAgain(null);
          }}
        />
      )}
    </>
  );
}

// For someone who connected one while they ran the installation, and no longer
// does. Nothing where there is none.
export function MyAiAccountsCard(): ReactNode {
  const rev = useStore((s) => s.aiRev);
  const [accounts, setAccounts] = useState<readonly AiAccount[]>([]);
  useEffect(() => {
    let live = true;
    const read = async (): Promise<void> => {
      try {
        const found = await call("myAiAccounts");
        if (live) {
          setAccounts(found);
        }
      } catch {
        // The last list stays until the next change.
      }
    };
    read().catch(failed);
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- it says the list is old
  }, [rev]);
  return accounts.length === 0 ? null : (
    <Card
      lead={L("ui.aiAccounts.mineLead")}
      title={L("ui.aiAccounts.mineTitle")}
    >
      <div className="table">
        {accounts.map((a) => (
          <Account account={a} key={a.id} />
        ))}
      </div>
    </Card>
  );
}
