// Where agents may reach outside this installation
// (docs/postgres-destinations.md), under the connectors, for the owner and
// administrators. The server reads what is typed again and decides alone: here
// it is only checked early, so nobody saves to find out.
import { useId, useState } from "react";
import type { ReactNode } from "react";

import {
  DESTINATION_LIMITS,
  destinationOf,
} from "../../../shared/destinations";
import type { DestinationRules } from "../../../shared/destinations";
import { L } from "../../../shared/lang";
import { call } from "../rpc";
import { toast } from "../store";
import { message } from "./Invite";
import { Card } from "./Pages";

const typedIn = (text: string): string[] =>
  text.split(/[\s,;]+/u).filter((t) => t !== "");

// What stops these from being kept, in words.
function wrongIn(typed: readonly string[]): string | undefined {
  const bad = typed.find((t) => destinationOf(t) === undefined);
  if (bad !== undefined) {
    return L("shared.destinations.invalid", { typed: bad });
  }
  return typed.length > DESTINATION_LIMITS.domains
    ? L("shared.destinations.tooMany", { max: DESTINATION_LIMITS.domains })
    : undefined;
}

function Form({ rules }: { rules: DestinationRules }): ReactNode {
  const hint = useId();
  const [restricted, setRestricted] = useState(rules.restricted);
  const [text, setText] = useState(rules.domains.join("\n"));
  const [busy, setBusy] = useState(false);
  const typed = typedIn(text);
  const wrong = restricted ? wrongIn(typed) : undefined;
  const changed =
    restricted !== rules.restricted ||
    (restricted && typed.join("\n") !== rules.domains.join("\n"));
  const able = !busy && changed && wrong === undefined;
  // The list is read again on the event every change sends.
  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      await call("setDestinations", {
        // Not shown, so nothing in it was meant to change.
        domains: restricted ? typed : rules.domains,
        restricted,
        revision: rules.revision,
      });
      toast(L("ui.destinations.saved"), undefined, "ok");
    } catch (error) {
      toast(message(error));
    }
    setBusy(false);
  };
  return (
    <form
      className="destinations"
      onSubmit={(e) => {
        e.preventDefault();
        if (able) {
          void save();
        }
      }}
    >
      <label className="field">
        <span className="field__label">{L("ui.destinations.reach")}</span>
        <select
          disabled={busy}
          onChange={(e) => {
            setRestricted(e.target.value === "listed");
          }}
          value={restricted ? "listed" : "any"}
        >
          <option value="any">{L("ui.destinations.any")}</option>
          <option value="listed">{L("ui.destinations.listed")}</option>
        </select>
      </label>
      {restricted && (
        <label className="field">
          <span className="field__label">{L("ui.destinations.domains")}</span>
          <textarea
            aria-describedby={hint}
            aria-invalid={wrong !== undefined}
            className="mono"
            disabled={busy}
            onChange={(e) => {
              setText(e.target.value);
            }}
            placeholder="example.com"
            rows={Math.min(12, Math.max(4, typed.length + 1))}
            spellCheck={false}
            value={text}
          />
          <span className="hint" id={hint}>
            {L("ui.destinations.hint")}
          </span>
        </label>
      )}
      {wrong !== undefined && (
        <p className="field__error" role="alert">
          {wrong}
        </p>
      )}
      {restricted && typed.length === 0 && (
        <p className="small">{L("ui.destinations.none")}</p>
      )}
      <p className="muted small">{L("ui.destinations.covers")}</p>
      <div>
        <button className="btn btn--sm" disabled={!able} type="submit">
          {L("ui.destinations.save")}
        </button>
      </div>
    </form>
  );
}

// Someone else's change starts the form over: this one would be refused.
export const AllowedDestinations = ({
  rules,
}: {
  rules: DestinationRules;
}): ReactNode => (
  <Card lead={L("ui.destinations.lead")} title={L("ui.destinations.title")}>
    <Form key={rules.revision} rules={rules} />
  </Card>
);
