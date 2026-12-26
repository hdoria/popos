// What this device is told of while the app is closed (docs/postgres-push.md),
// or why this browser can't be.
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { PUSH_LEVELS } from "../../../shared/push";
import type { PushLevel } from "../../../shared/push";
import {
  choosePush,
  offersPush,
  pushLevel,
  pushPlace,
  refreshPush,
} from "../push";
import type { PushPlace } from "../push";
import { radioKeys } from "../radio-keys";
import { toast, useStore } from "../store";
import { LoadFailed } from "./AccessOrigins";
import { Card } from "./Pages";
import { Icon } from "./ui";

const LEVEL: Record<PushLevel, () => string> = {
  all: () => L("ui.pushCard.all"),
  mine: () => L("ui.pushCard.mine"),
  off: () => L("ui.pushCard.off"),
};

const WHY_NOT: Record<Exclude<PushPlace, "ready">, () => string> = {
  blocked: () => L("ui.pushCard.blocked"),
  insecure: () => L("ui.pushCard.insecure"),
  install: () => L("ui.pushCard.install"),
  unsupported: () => L("ui.pushCard.unsupported"),
};

function Choice({
  answered,
}: {
  answered: (allowed: boolean) => void;
}): ReactNode {
  const [level, setLevel] = useState<PushLevel>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const language = useStore((s) => s.settings.language);

  useEffect(() => {
    let live = true;
    const read = async (): Promise<void> => {
      try {
        const now = await pushLevel();
        if (live) {
          setLevel(now);
        }
      } catch {
        if (live) {
          setFailed(true);
        }
      }
    };
    void read();
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- it says the person asked again
  }, [tries]);

  // The notices come in the language of the app.
  useEffect(() => {
    void refreshPush();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- it says the language changed
  }, [language]);

  const choose = async (next: PushLevel): Promise<void> => {
    setBusy(true);
    try {
      const allowed = await choosePush(next);
      answered(allowed);
      if (allowed) {
        setLevel(next);
      }
    } catch {
      toast(L("ui.pushCard.failed"));
    }
    setBusy(false);
  };

  if (failed) {
    return (
      <LoadFailed
        retry={() => {
          setFailed(false);
          setTries((n) => n + 1);
        }}
      />
    );
  }
  return (
    <div className="key-row people-roles__theme">
      <Icon name="bell" />
      <div className="grow">
        <strong>{L("ui.pushCard.thisDevice")}</strong>
        <p className="muted small">{L("ui.pushCard.mineIs")}</p>
      </div>
      <div
        aria-busy={busy}
        aria-label={L("ui.pushCard.title")}
        className="segmented"
        role="radiogroup"
        {...radioKeys("moves")}
      >
        {PUSH_LEVELS.map((one) => (
          <button
            aria-checked={level === one}
            className={level === one ? "is-active" : ""}
            disabled={busy || level === undefined}
            key={one}
            onClick={() => {
              void choose(one);
            }}
            role="radio"
            type="button"
          >
            {LEVEL[one]()}
          </button>
        ))}
      </div>
    </div>
  );
}

export function PushCard(): ReactNode {
  const [place, setPlace] = useState(pushPlace);
  const [refused, setRefused] = useState(false);

  // Allowed or blocked in the browser's own settings, and back here.
  useEffect(() => {
    const look = (): void => {
      setPlace(pushPlace());
    };
    window.addEventListener("focus", look);
    return () => {
      window.removeEventListener("focus", look);
    };
  }, []);

  if (!offersPush()) {
    return null;
  }
  return (
    <Card lead={L("ui.pushCard.lead")} title={L("ui.pushCard.title")}>
      {place === "ready" ? (
        <Choice
          answered={(allowed) => {
            setPlace(pushPlace());
            setRefused(!allowed);
          }}
        />
      ) : (
        <p className="muted small">{WHY_NOT[place]()}</p>
      )}
      {place === "ready" && refused && (
        <p className="muted small" role="status">
          {L("ui.pushCard.notAllowed")}
        </p>
      )}
    </Card>
  );
}
