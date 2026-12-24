// The month's limit on AI use, in Usage (PostgreSQL, docs/postgres-reports.md):
// how much of it is gone, and the field that sets it or takes it away.
import { useId, useState } from "react";
import type { ReactNode } from "react";

import { isAiLimit, LEAST_ROOM, MAX_AI_LIMIT } from "../../../shared/ai-limit";
import type { MonthlyLimit } from "../../../shared/ai-limit";
import { L } from "../../../shared/lang";
import { call } from "../rpc";
import { toast } from "../store";
import { message } from "./Invite";
import { tokens } from "./ui";

function Meter({ limit, used }: { limit: number; used: number }): ReactNode {
  const full = limit - used < LEAST_ROOM;
  // Never "100%" while there is still some left.
  const percent = used >= limit ? 100 : Math.floor((used / limit) * 100);
  return (
    <div
      className={full ? "usage-limit__state is-danger" : "usage-limit__state"}
    >
      <span
        aria-label={L("ui.aiLimit.title")}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent}
        className="usage-meter"
        role="progressbar"
      >
        <span className="usage-meter__fill" style={{ width: `${percent}%` }} />
      </span>
      <p className="small">
        {full
          ? L("ui.aiLimit.reached")
          : L("ui.aiLimit.left", { left: tokens(limit - used), percent })}
      </p>
    </div>
  );
}

function LimitForm({ limit }: { limit: number | null }): ReactNode {
  const hint = useId();
  const [draft, setDraft] = useState(limit === null ? "" : String(limit));
  const [busy, setBusy] = useState(false);
  const asked = draft.trim() === "" ? undefined : Number(draft);
  const next = isAiLimit(asked) ? asked : undefined;
  const able = !busy && next !== undefined && next !== limit;
  // The page reads its numbers again on the event every change sends.
  const save = async (value: number | null): Promise<void> => {
    setBusy(true);
    try {
      await call("setAiLimit", { tokens: value });
    } catch (error) {
      toast(message(error));
    }
    setBusy(false);
  };
  return (
    <form
      className="usage-limit__form"
      onSubmit={(e) => {
        e.preventDefault();
        if (able) {
          void save(next);
        }
      }}
    >
      <label className="field">
        <span className="field__label">{L("ui.aiLimit.field")}</span>
        <input
          aria-describedby={hint}
          className="input"
          disabled={busy}
          inputMode="numeric"
          max={MAX_AI_LIMIT}
          min={0}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
          placeholder={L("ui.usage.noLimit")}
          step={1}
          type="number"
          value={draft}
        />
        <span className="hint" id={hint}>
          {next === undefined
            ? L("ui.aiLimit.hint")
            : L("ui.aiLimit.preview", { amount: tokens(next) })}
        </span>
      </label>
      <div className="usage-limit__actions">
        <button className="btn btn--sm" disabled={!able} type="submit">
          {L("ui.aiLimit.save")}
        </button>
        {limit !== null && (
          <button
            className="btn btn--ghost btn--sm"
            disabled={busy}
            onClick={() => {
              void save(null);
            }}
            type="button"
          >
            {L("ui.aiLimit.remove")}
          </button>
        )}
      </div>
    </form>
  );
}

export function AiLimit({ held, limit, used }: MonthlyLimit): ReactNode {
  return (
    <section className="read-group usage-card usage-limit">
      <h2>{L("ui.aiLimit.title")}</h2>
      <p className="muted small usage-card__lead">{L("ui.aiLimit.about")}</p>
      <p className="usage-limit__total">
        <strong>{tokens(used)}</strong>{" "}
        <span className="muted small">
          {limit === null
            ? L("ui.aiLimit.usedNoLimit")
            : L("ui.aiLimit.usedOf", { limit: tokens(limit) })}
        </span>
      </p>
      {held > 0 && (
        <p className="muted small usage-limit__held">
          {L("ui.aiLimit.held", { held: tokens(held) })}
        </p>
      )}
      {limit !== null && <Meter limit={limit} used={used} />}
      <LimitForm key={limit ?? "none"} limit={limit} />
    </section>
  );
}
