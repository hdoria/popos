// The address I sign in with (docs/adr/0013), on a server that sends email: set
// or changed here, it counts once the code sent to it is typed on this same
// page. And the notice on my other devices when it changed.
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";

import { L, locale } from "../../../shared/lang";
import type { ConfirmedEmail, MyEmail } from "../../../shared/sign-in-email";
import { call } from "../rpc";
import { navigate, toast, useStore } from "../store";
import { useReadAgain } from "../use-read-again";
import { LoadFailed } from "./AccessOrigins";
import { message } from "./Invite";
import { Icon } from "./ui";

// What this browser last saw of my address, so a change made elsewhere is told
// even if this one was closed at the time.
const seenKey = (personId: string): string => `popos.myEmail.${personId}`;
const mark = (mine: Pick<MyEmail, "confirmedAt">): string =>
  String(mine.confirmedAt ?? 0);
const remember = (personId: string, seen: string): void => {
  localStorage.setItem(seenKey(personId), seen);
};
const seenHere = (personId: string): string | null =>
  localStorage.getItem(seenKey(personId));

// The code typed in this browser and not known to have failed, as when it
// counted and the network lost the answer: until when it could count, and the
// address it was for. Every tab of this browser reads it.
const typedKey = (personId: string): string => `${seenKey(personId)}.typed`;
const typing = (
  personId: string,
  { email, expiresAt }: NonNullable<MyEmail["pending"]>
): void => {
  try {
    localStorage.setItem(typedKey(personId), `${expiresAt} ${email}`);
  } catch {
    // A full storage only costs a notice too many.
  }
};
const forgetTyped = (personId: string): void => {
  localStorage.removeItem(typedKey(personId));
};
// Both times are the server's.
const typedHere = (personId: string, mine: MyEmail): boolean => {
  const [until, email] = (localStorage.getItem(typedKey(personId)) ?? "").split(
    " "
  );
  return email === mine.email && (mine.confirmedAt ?? 0) < Number(until);
};

const askMine = async (): Promise<MyEmail> => await call("myEmail");

const minutesTo = (at: number): number =>
  Math.max(1, Math.ceil((at - Date.now()) / 60_000));

function wrongWords(done: Exclude<ConfirmedEmail, { status: "done" }>): string {
  if (done.status === "wrong" && done.left > 0) {
    return L("shared.signIn.wrongCode", { left: done.left });
  }
  return done.status === "taken"
    ? L("ui.myEmail.taken")
    : L("ui.myEmail.askAgain");
}

// Another code, once the last one is old enough.
function Resend({
  at,
  onClick,
}: {
  at: number;
  onClick: () => void;
}): ReactNode {
  const [ready, setReady] = useState<number>();
  useEffect(() => {
    const timer = setTimeout(
      () => {
        setReady(at);
      },
      Math.max(0, at - Date.now())
    );
    return () => {
      clearTimeout(timer);
    };
  }, [at]);
  return (
    <button
      type="button"
      className="btn btn--ghost btn--sm"
      disabled={ready !== at}
      onClick={onClick}
    >
      {L("shared.signIn.resend")}
    </button>
  );
}

function CodeForm({
  error,
  onAgain,
  onCode,
  onOther,
  pending,
}: {
  error: string;
  onAgain: () => void;
  onCode: (code: string) => void;
  onOther: () => void;
  pending: NonNullable<MyEmail["pending"]>;
}): ReactNode {
  const [code, setCode] = useState("");
  const submit = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
    onCode(code);
    setCode("");
  };
  return (
    <form className="my-email__form" onSubmit={submit}>
      <label className="field">
        <span className="field__label">
          {pending.unsent
            ? L("shared.signIn.code")
            : L("ui.myEmail.sent", { email: pending.email })}
        </span>
        <input
          autoFocus
          autoComplete="one-time-code"
          inputMode="numeric"
          maxLength={20}
          value={code}
          aria-invalid={error !== ""}
          onChange={(event) => {
            setCode(event.target.value);
          }}
        />
      </label>
      <div className="row my-email__actions">
        <button
          type="submit"
          className="btn btn--primary btn--sm"
          disabled={code.trim() === ""}
        >
          {L("ui.myEmail.confirm")}
        </button>
        <Resend at={pending.resendAt} onClick={onAgain} />
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={onOther}
        >
          {L("shared.signIn.changeEmail")}
        </button>
      </div>
    </form>
  );
}

function AddressForm({
  busy,
  onEmail,
}: {
  busy: boolean;
  onEmail: (email: string) => void;
}): ReactNode {
  const [email, setEmail] = useState("");
  const submit = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
    onEmail(email);
  };
  return (
    <form className="my-email__form" onSubmit={submit}>
      <label className="field">
        <span className="field__label">{L("shared.signIn.email")}</span>
        <input
          type="email"
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={254}
          value={email}
          onChange={(event) => {
            setEmail(event.target.value);
          }}
        />
      </label>
      <div className="row my-email__actions">
        <button
          type="submit"
          className="btn btn--sm"
          disabled={busy || email.trim() === ""}
        >
          {L("shared.signIn.sendCode")}
        </button>
      </div>
    </form>
  );
}

// Without `mine`, nobody knows yet whether there is one.
function Address({
  mine,
  onChange,
  retry,
}: {
  mine: MyEmail | undefined;
  onChange?: (() => void) | undefined;
  retry: (() => void) | undefined;
}): ReactNode {
  const { confirmedAt, email } = mine ?? {};
  const date = new Date(confirmedAt ?? 0).toLocaleDateString(locale());
  return (
    <div className="key-row">
      <Icon name="key" />
      <div className="grow">
        <strong>{L("ui.myEmail.title")}</strong>
        {mine !== undefined && (
          <p className="muted small">
            {email === undefined
              ? L("ui.myEmail.none")
              : L("ui.myEmail.have", { date, email })}
          </p>
        )}
        {retry !== undefined && <LoadFailed retry={retry} />}
      </div>
      {onChange && (
        <button type="button" className="btn btn--sm" onClick={onChange}>
          {L("ui.myEmail.change")}
        </button>
      )}
    </div>
  );
}

export function MyEmailRow({ personId }: { personId: string }): ReactNode {
  const rev = useStore((s) => s.myEmailRev);
  const { found: mine, keep, retry, said } = useReadAgain(askMine, rev);
  const [writing, setWriting] = useState(false);
  // The code that is over here, or left to type another address: a read that
  // comes late may still have it.
  const [left, setLeft] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const failed = said ? retry : undefined;
  if (!mine) {
    return failed === undefined ? null : (
      <div className="my-email" data-testid="my-email">
        <Address mine={undefined} retry={failed} />
      </div>
    );
  }
  const { pending: waiting, ...confirmed } = mine;
  const pending = waiting?.resendAt === left ? undefined : waiting;
  const during = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (error_) {
      setError(message(error_));
    }
    setBusy(false);
  };
  const ask = async (email: string): Promise<void> => {
    await during(async () => {
      const asked = await call("askMyEmail", { email });
      if ("retryAt" in asked) {
        const minutes = minutesTo(asked.retryAt);
        setError(L("shared.signIn.limited", { minutes }));
      } else {
        // Read again, not kept from the answer: by now the message may have been
        // refused. Until it comes, the code left is still the one known here.
        const now = await askMine();
        // Asked for again at once, the code left is the one that counts.
        setLeft(undefined);
        keep(now);
        setWriting(false);
      }
    });
  };
  const confirm = async (code: string): Promise<void> => {
    await during(async () => {
      if (pending !== undefined) {
        typing(personId, pending);
      }
      const done = await call("confirmMyEmail", { code });
      if (done.status === "done") {
        const { confirmedAt, email } = done;
        remember(personId, mark(done));
        forgetTyped(personId);
        keep({ ...confirmed, confirmedAt, email });
        toast(L("ui.myEmail.done", { email }));
        return;
      }
      // Over may be the word for a code that counted, its answer lost.
      if (done.status !== "gone") {
        forgetTyped(personId);
      }
      setError(wrongWords(done));
      if (done.status !== "wrong" || done.left === 0) {
        // The code is over. How the address stands, only a read says.
        setLeft(waiting?.resendAt);
        setWriting(true);
      }
    });
  };
  const typesAddress =
    pending === undefined && (writing || confirmed.email === undefined);
  return (
    <div className="my-email" data-testid="my-email">
      <Address
        mine={confirmed}
        retry={failed}
        onChange={
          pending !== undefined || typesAddress
            ? undefined
            : () => {
                setWriting(true);
              }
        }
      />
      {pending !== undefined && (
        <CodeForm
          error={error}
          pending={pending}
          onAgain={() => {
            void ask(pending.email);
          }}
          onCode={(code) => {
            void confirm(code);
          }}
          onOther={() => {
            setError("");
            setLeft(pending.resendAt);
            setWriting(true);
          }}
        />
      )}
      {pending?.unsent === true && error === "" && (
        <p className="note note--error" role="alert">
          {L("ui.myEmail.unsent", { email: pending.email })}
        </p>
      )}
      {typesAddress && (
        <AddressForm
          busy={busy}
          onEmail={(email) => {
            void ask(email);
          }}
        />
      )}
      {error !== "" && (
        <p className="note note--error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

// My address as the server had it, and what was known here when it was asked.
interface Read {
  mine: MyEmail;
  rev: number;
  seen: string | null;
}

// Whether what was read is a change made somewhere else, for a browser whose
// mark by now is `seen`.
function changedElsewhere(found: Read, seen: string | null): boolean {
  const at = found.mine.confirmedAt ?? 0;
  // A device that never looked was told nothing: what counts is whether the
  // address changed after it signed in.
  if (seen === null) {
    return at > (found.mine.signedInAt ?? 0);
  }
  // Any other one counts, an older one too: a backup brings it back. But a read
  // that left before the mark changed may have the address from before it.
  return found.seen === seen ? mark(found.mine) !== seen : at > Number(seen);
}

// Over every page, until it is answered: my address changed somewhere else.
export function MyEmailNotice(): ReactNode {
  const personId = useStore((s) => s.you);
  const rev = useStore((s) => s.myEmailRev);
  const read = useCallback(async (): Promise<Read> => {
    const seen = seenHere(personId);
    return { mine: await askMine(), rev, seen };
  }, [personId, rev]);
  const { found } = useReadAgain(read, rev);
  const [answered, setAnswered] = useState("");
  if (!found || personId === "") {
    return null;
  }
  const { mine } = found;
  const now = mark(mine);
  const seen = seenHere(personId);
  const elsewhere = changedElsewhere(found, seen);
  const news = elsewhere && !typedHere(personId, mine);
  if (elsewhere && !news) {
    forgetTyped(personId);
  }
  if (!news && (elsewhere || seen === null)) {
    remember(personId, now);
  }
  if (mine.email === undefined || !news || answered === now) {
    return null;
  }
  const answer = (): void => {
    remember(personId, now);
    setAnswered(now);
  };
  return (
    <aside className="email-banner" role="alert">
      <div>
        <strong>
          {/* Read before the last news, it may be one that no longer counts. */}
          {found.rev === rev
            ? L("ui.myEmail.changed", { email: mine.email })
            : L("ui.myEmail.changedUnread")}
        </strong>
        <div>{L("ui.myEmail.changedHelp")}</div>
      </div>
      <button
        type="button"
        className="btn btn--primary btn--sm"
        onClick={answer}
      >
        {L("ui.myEmail.itWasMe")}
      </button>
      <button
        type="button"
        className="btn btn--sm"
        onClick={() => {
          answer();
          navigate({ kind: "people" });
        }}
      >
        {L("ui.myEmail.check")}
      </button>
    </aside>
  );
}
