// The subscriptions of an installation (docs/adr/0012), beside its providers'
// keys (AiProviders.tsx): each account by the name it was given, whose it is,
// whom it answers, how it stands, what is left of its plan, signing in again,
// renaming and removing it. Only its own person signs in to it or lets it
// answer everyone, while they run the installation. After that they still see,
// rename and remove theirs.
import { useId, useRef, useState } from "react";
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
import { useReadAgain } from "../use-read-again";
import { LoadFailed } from "./AccessOrigins";
import { AiAccountDialog, Mark } from "./AiAccountDialog";
import { confirmDialog } from "./Dialogs";
import { message } from "./Invite";
import { Card } from "./Pages";
import { Icon } from "./ui";

const askMine = async (): Promise<readonly AiAccount[]> =>
  await call("myAiAccounts");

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

// Programs name their plans in lower case: "max", "pro".
const planOf = (a: AiAccount): string => {
  const { name } = PLANS[a.provider];
  return a.plan === undefined
    ? name
    : `${name} ${a.plan.charAt(0).toUpperCase()}${a.plan.slice(1)}`;
};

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
    planOf(a),
    ...(a.agents > 0 ? [L("ui.aiProviders.usedBy", { n: a.agents })] : []),
  ].join(" · ");
  return (
    <div
      className="table__row people-roles__role-row ai-accounts__row"
      data-account={a.name}
    >
      <Mark provider={a.provider} />
      <div className="person-row__who grow">
        <div className="ai-accounts__name">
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
          <span className={state.tone}>{state.label}</span>
        </div>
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
      </div>
      <div className="people-roles__actions">
        <Audience
          account={a}
          disabled={busy}
          onPick={(audience) => {
            pick(audience).catch(failed);
          }}
          runs={runs}
        />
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
            <span className="sr-only"> {a.name}</span>
          </button>
        )}
        {!renaming && (
          <button
            className="icon-btn"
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
            title={L("ui.aiAccounts.rename")}
            type="button"
          >
            <Icon name="edit" />
            <span className="sr-only">
              {L("ui.aiAccounts.rename")} {a.name}
            </span>
          </button>
        )}
        <button
          className="icon-btn"
          disabled={busy}
          onClick={() => {
            remove().catch(failed);
          }}
          title={L("ui.aiAccounts.remove")}
          type="button"
        >
          <Icon name="trash" />
          <span className="sr-only">
            {L("ui.aiAccounts.remove")} {a.name}
          </span>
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
  const { found, over, retry, said } = useReadAgain(askMine, rev);
  // Most people have none, and no card. Without the list nobody knows, so it is
  // said only once nothing else will ask for it: before that, the card would
  // come and go on the page of someone who has none.
  if (found === undefined ? !over : found.length === 0) {
    return null;
  }
  return (
    <Card
      lead={found && L("ui.aiAccounts.mineLead")}
      title={L("ui.aiAccounts.mineTitle")}
    >
      {said && <LoadFailed retry={retry} />}
      {found !== undefined && (
        <div className="table">
          {found.map((a) => (
            <Account account={a} key={a.id} />
          ))}
        </div>
      )}
    </Card>
  );
}
