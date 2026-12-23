// The subscriptions of an installation (docs/adr/0012), beside its providers'
// keys (AiProviders.tsx): each account by the name it was given, how it
// stands, what is left of its plan, signing in again and removing it.
import { useState } from "react";
import type { ReactNode } from "react";

import { ofCompany, PLANS } from "../../../shared/ai-accounts";
import type { AiAccount, AiSignIn } from "../../../shared/ai-accounts";
import { L, locale } from "../../../shared/lang";
import { call } from "../rpc";
import { toast } from "../store";
import { AiAccountDialog } from "./AiAccountDialog";
import { confirmDialog } from "./Dialogs";
import { message } from "./Invite";
import { Card } from "./Pages";
import { Icon } from "./ui";

const failed = (e: unknown): void => {
  toast(message(e));
};

function stateOf(a: AiAccount): { label: string; tone: string } {
  if (a.signingIn) {
    return { label: L("ui.aiAccounts.signingIn"), tone: "tag" };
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

function hintOf(a: AiAccount): string | undefined {
  if (a.state === "signed-out") {
    return L("ui.aiAccounts.signedOutHint");
  }
  if (a.state === "ready") {
    return undefined;
  }
  return a.until === undefined
    ? L("ui.aiAccounts.limitedHint")
    : L("ui.aiAccounts.limitedUntil", { when: when(a.until) });
}

function Account({
  account: a,
  onSignIn,
}: {
  account: AiAccount;
  onSignIn: (signIn: AiSignIn) => void;
}): ReactNode {
  const [busy, setBusy] = useState(false);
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
  const state = stateOf(a);
  const hint = hintOf(a);
  const details = [
    `${PLANS[a.provider].name}${a.plan === undefined ? "" : ` ${a.plan}`}`,
    ...(a.agents > 0 ? [L("ui.aiProviders.usedBy", { n: a.agents })] : []),
  ].join(" · ");
  const named = <span className="sr-only"> {a.name}</span>;
  return (
    <div className="table__row people-roles__role-row" data-account={a.name}>
      <div className="person-row__who grow">
        <strong>{a.name}</strong>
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
        <span className={state.tone}>{state.label}</span>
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

export function AiAccountsCard({
  accounts,
}: {
  accounts: readonly AiAccount[];
}): ReactNode {
  const [open, setOpen] = useState<
    { of: AiAccount; signIn: AiSignIn } | "new" | null
  >(null);
  return (
    <Card
      action={
        <button
          className="btn btn--primary btn--sm"
          onClick={() => {
            setOpen("new");
          }}
          type="button"
        >
          <Icon name="plus" size={14} /> {L("ui.aiAccounts.connect")}
        </button>
      }
      lead={L("ui.aiAccounts.lead")}
      title={L("ui.aiAccounts.title")}
    >
      {accounts.length === 0 ? (
        <p className="muted small">{L("ui.aiAccounts.empty")}</p>
      ) : (
        <div className="table">
          {accounts.map((a) => (
            <Account
              account={a}
              key={a.id}
              onSignIn={(signIn) => {
                setOpen({ of: a, signIn });
              }}
            />
          ))}
        </div>
      )}
      {open !== null && (
        <AiAccountDialog
          {...(open === "new" ? {} : { account: open })}
          onClose={() => {
            setOpen(null);
          }}
        />
      )}
    </Card>
  );
}
