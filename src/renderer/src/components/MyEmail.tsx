// The address I sign in with (docs/adr/0013), on a server that sends email: set
// or changed here, it counts once the code sent to it is typed on this same
// page. And the notice on my other devices when it changed.
import { useCallback, useEffect, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";

import { ASKED_EMAIL } from "../../../shared/asked-email";
import { L, locale } from "../../../shared/lang";
import { signInEmail } from "../../../shared/sign-in-email";
import type { ConfirmedEmail, MyEmail } from "../../../shared/sign-in-email";
import { askedHere, dropAsked, keepAsked } from "../asked-email";
import { call } from "../rpc";
import { NoAnswer } from "../rpc-errors";
import { navigate, toast, useStore } from "../store";
import { useReadAgain } from "../use-read-again";
import { LoadFailed } from "./AccessOrigins";
import { message } from "./Invite";
import { Icon } from "./ui";

// What this browser last saw of my address, so a change made elsewhere is told
// even if this one was closed at the time.
const seenKey = (personId: string): string => `${ASKED_EMAIL.start}${personId}`;
const mark = (mine: Pick<MyEmail, "confirmedAt">): string =>
  String(mine.confirmedAt ?? 0);
const remember = (personId: string, seen: string): void => {
  try {
    localStorage.setItem(seenKey(personId), seen);
  } catch {
    // A full storage only costs a notice too many.
  }
};
const seenHere = (personId: string): string | null =>
  localStorage.getItem(seenKey(personId));

// The last sign-in this browser looked at my address in, by the server's clock.
// Signing out leaves it and the mark, and what changed before the next sign-in
// is no news to it. Apart from the mark, which a page of an older version reads.
const lookedKey = (personId: string): string => `${seenKey(personId)}.signedIn`;
const lastLooked = (personId: string): string | null =>
  localStorage.getItem(lookedKey(personId));
const keepLooked = (personId: string, { signedInAt = 0 }: MyEmail): void => {
  if (signedInAt > Number(lastLooked(personId))) {
    try {
      localStorage.setItem(lookedKey(personId), String(signedInAt));
    } catch {
      // A full storage: the next time it is drawn tries again.
    }
  }
};
// What was told stays to be told until it is answered, in the next sign-in too.
const keepTold = (personId: string): void => {
  if (seenHere(personId) === null) {
    remember(personId, mark({}));
  }
  localStorage.removeItem(lookedKey(personId));
};
// With a mark and no sign-in, a notice waits for its answer, or the mark is from
// before the sign-in was kept: better a notice too many than one too few.
const lookedSinceSignIn = (
  personId: string,
  { signedInAt = 0 }: MyEmail
): boolean => {
  const last = lastLooked(personId);
  return last === null
    ? seenHere(personId) !== null
    : Number(last) >= signedInAt;
};

// The change made here, in the mark: only then is what was asked for forgotten,
// for a tab that draws between the two, or a storage too full for the mark.
const rememberOwn = (personId: string, seen: string): void => {
  remember(personId, seen);
  if (seenHere(personId) === seen) {
    dropAsked(personId);
  }
};
// The form may show an address asked for with this device's key somewhere else: a
// code typed here says nothing of that one.
const codeMayCount = (personId: string, email: string, until: number): void => {
  if (askedHere(personId).email === email) {
    keepAsked(personId, email, until);
  }
};
// Both times are the server's.
const madeHere = (personId: string, mine: MyEmail): boolean => {
  const { email, until } = askedHere(personId);
  return email === mine.email && (mine.confirmedAt ?? 0) < until;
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
  email,
  onEmail,
  onType,
}: {
  busy: boolean;
  email: string;
  onEmail: (email: string) => void;
  onType: (email: string) => void;
}): ReactNode {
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
            onType(event.target.value);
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

// What the network lost: the answer to something done in the form, or the read
// that follows a code asked for.
interface Lost {
  // The address it was about.
  email: string;
  nth: number;
  // Whether a read shows what was asked for. One that doesn't leaves it said:
  // the server may never have heard of it.
  there: (mine: MyEmail) => boolean;
  words: string;
}

// What the last thing done in the form left to be said, the code left in it and
// the address written in it. `shown` is the number of the read in `mine`
// (use-read-again.ts).
function useDone(
  mine: MyEmail | undefined,
  shown: number
): {
  // The form where this address was asked for, and no other.
  closes: (email: string) => void;
  error: string;
  left: number | undefined;
  loses: (what: Lost) => void;
  say: (words: string) => void;
  setLeft: (left: number | undefined) => void;
  setWriting: Dispatch<SetStateAction<string | undefined>>;
  writing: string | undefined;
} {
  // The code that is over here, or left to type another address: a read that
  // comes late may still have it.
  const [left, setLeft] = useState<number>();
  // The address asked for in the form that is open, "" before it: only its code
  // takes the place of the form.
  const [writing, setWriting] = useState<string>();
  // What was answered: no read changes it.
  const [answered, setAnswered] = useState("");
  // With the code that was left when it was done.
  const [lost, setLost] = useState<Lost & { left: number | undefined }>();
  const closes = (email: string): void => {
    setWriting((now) => (now === email ? undefined : now));
  };
  if (
    mine !== undefined &&
    lost !== undefined &&
    shown > lost.nth &&
    lost.there(mine)
  ) {
    // One that began later came, also with the same code asked for again. A code
    // left since then stays left, and the form to ask for another stays open.
    const still = left === lost.left ? undefined : left;
    setLost(undefined);
    setLeft(still);
    if (still === undefined || mine.pending?.resendAt !== still) {
      closes(lost.email);
    }
  }
  return {
    closes,
    error: answered === "" ? (lost?.words ?? "") : answered,
    left,
    loses: (what) => {
      // One that began later and was lost first is still the one to wait for.
      setLost((last) =>
        last !== undefined && last.nth > what.nth ? last : { ...what, left }
      );
    },
    say: (words) => {
      setAnswered(words);
      // Said no more, and what a newer read brings of its code still to come.
      setLost((last) => last && { ...last, words: "" });
    },
    setLeft,
    setWriting,
    writing,
  };
}

export function MyEmailRow({ personId }: { personId: string }): ReactNode {
  const rev = useStore((s) => s.myEmailRev);
  const {
    found: mine,
    keep,
    readAfter,
    reading,
    retry,
    said,
    shown,
  } = useReadAgain(askMine, rev);
  const { closes, error, left, loses, say, setLeft, setWriting, writing } =
    useDone(mine, shown);
  const [busy, setBusy] = useState(false);
  // What is in the form, also while a code has its place.
  const [typed, setTyped] = useState("");
  const failed = said ? retry : undefined;
  if (!mine) {
    return failed === undefined ? null : (
      <div className="my-email" data-testid="my-email">
        <Address mine={undefined} retry={failed} />
      </div>
    );
  }
  const { pending: waiting, ...confirmed } = mine;
  const pending =
    waiting?.resendAt === left || (writing ?? waiting?.email) !== waiting?.email
      ? undefined
      : waiting;
  // Typed in its field, not sent again from a form that may show another's, and
  // not over a code for the same one that may have counted.
  const keepTyped = (email: string): void => {
    if (pending === undefined && askedHere(personId).email !== email) {
      keepAsked(personId, email, 0);
    }
  };
  // The form opens again without the address already asked for, and with one
  // still being typed when a code took its place.
  const forgets = (email: string): void => {
    setTyped((now) => (signInEmail(now) === email ? "" : now));
  };
  // Said, and read again by itself, since no news may come of it. The address
  // was asked for here all the same: its code may be on its way. One whose code
  // may have counted comes first: that one is the change to know as made here.
  const waitsFor = (what: Lost): void => {
    if (askedHere(personId).until === 0) {
      keepTyped(what.email);
    }
    loses(what);
    readAfter(what.nth);
  };
  const during = async (
    what: Pick<Lost, "email" | "there">,
    work: () => Promise<void>
  ): Promise<void> => {
    setBusy(true);
    say("");
    try {
      await work();
    } catch (error_) {
      const words = message(error_);
      if (error_ instanceof NoAnswer) {
        // Done or not, only a read that begins from here on tells. Said over
        // what something done meanwhile was answered.
        say("");
        waitsFor({ ...what, nth: reading().nth, words });
      } else {
        say(words);
      }
    }
    setBusy(false);
  };
  const ask = async (asking: string): Promise<void> => {
    // As the server writes it. What it wouldn't take, it refuses.
    const email = signInEmail(asking) ?? "";
    if (pending === undefined) {
      setWriting(email);
    }
    // Its code, or the address as mine, and neither was there before. But a code
    // too new to be sent again is itself the answer.
    const old = waiting !== undefined && waiting.resendAt <= Date.now();
    const there: Lost["there"] = ({ email: now, pending: code }) =>
      (code?.email === email && !(old && code.resendAt === waiting.resendAt)) ||
      (now === email && now !== confirmed.email);
    await during({ email, there }, async () => {
      const asked = await call("askMyEmail", { email: asking });
      if ("retryAt" in asked) {
        const minutes = minutesTo(asked.retryAt);
        say(L("shared.signIn.limited", { minutes }));
      } else {
        keepTyped(asked.email);
        // Read again, not kept from the answer: by now the message may have been
        // refused. Until it comes, the code left is still the one known here.
        const { keepRead, nth } = reading();
        try {
          const now = await askMine();
          // Asked for again at once, the code left is the one that counts.
          setLeft(undefined);
          // Refused while this was on its way, another read began for the news.
          keepRead(now);
          closes(email);
        } catch (error_) {
          if (!(error_ instanceof NoAnswer)) {
            throw error_;
          }
          const words = message(error_);
          // It was asked for: only nothing of it, nor of another one asked for
          // since, leaves something to be said.
          const answered: Lost["there"] = ({ email: now, pending: code }) =>
            code !== undefined || now === email || now !== confirmed.email;
          waitsFor({ email, nth, there: answered, words });
        }
      }
    });
  };
  const confirm = async (code: string): Promise<void> => {
    const { email: to = "", expiresAt = 0, resendAt } = pending ?? {};
    // The same address again: only its code gone tells.
    const there: Lost["there"] = (now) =>
      now.email === to && now.pending?.resendAt !== resendAt;
    await during({ email: to, there }, async () => {
      codeMayCount(personId, to, expiresAt);
      const done = await call("confirmMyEmail", { code });
      if (done.status === "done") {
        const { confirmedAt, email } = done;
        rememberOwn(personId, mark(done));
        keep({ ...confirmed, confirmedAt, email });
        closes(to);
        toast(L("ui.myEmail.done", { email }));
        return;
      }
      // Over may be the word for a code that counted, its answer lost.
      if (done.status !== "gone") {
        codeMayCount(personId, to, 0);
      }
      say(wrongWords(done));
      if (done.status !== "wrong" || done.left === 0) {
        // The code is over. How the address stands, only a read says.
        setLeft(waiting?.resendAt);
        forgets(to);
        // Another code for it may be on its way, or another address asked for.
        setWriting((now) => now ?? to);
      }
    });
  };
  const typesAddress =
    pending === undefined &&
    (writing !== undefined || confirmed.email === undefined);
  return (
    <div className="my-email" data-testid="my-email">
      <Address
        mine={confirmed}
        retry={failed}
        onChange={
          pending !== undefined || typesAddress
            ? undefined
            : () => {
                setTyped("");
                setWriting("");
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
            say("");
            setLeft(pending.resendAt);
            forgets(pending.email);
            setWriting("");
          }}
        />
      )}
      {/* By code: a screen reader says it again when the next one can't go
          either, and not at each read. */}
      {pending?.unsent === true && error === "" && (
        <p key={pending.resendAt} className="note note--error" role="alert">
          {L("ui.myEmail.unsent", { email: pending.email })}
        </p>
      )}
      {typesAddress && (
        <AddressForm
          busy={busy}
          email={typed}
          onEmail={(email) => {
            void ask(email);
          }}
          onType={setTyped}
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

// Whether what was read is not what this browser last saw, its mark by now being
// `seen`.
function differs(found: Read, seen: string | null): boolean {
  if (seen === null) {
    return true;
  }
  // Any other one counts, an older one too: a backup brings it back. But a read
  // that left before the mark changed may have the address from before it.
  return found.seen === seen
    ? mark(found.mine) !== seen
    : (found.mine.confirmedAt ?? 0) > Number(seen);
}

// What a device that didn't look since it signed in is not told: it signed in
// after the change.
const knownBySigningIn = (personId: string, mine: MyEmail): boolean =>
  !lookedSinceSignIn(personId, mine) &&
  (mine.confirmedAt ?? 0) <= (mine.signedInAt ?? 0);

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
  const changed = differs(found, seenHere(personId));
  const own = madeHere(personId, mine);
  const news = changed && !own && !knownBySigningIn(personId, mine);
  if (changed && !news) {
    (own ? rememberOwn : remember)(personId, now);
  }
  if (news) {
    keepTold(personId);
  } else {
    keepLooked(personId, mine);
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
