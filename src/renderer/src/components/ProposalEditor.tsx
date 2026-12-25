// The words of a proposal, to be changed by whoever asked before they approve
// it (PostgresToolApprovals.tsx). Nothing here approves: using the text goes
// back to the card, which then reads exactly as it would run.
import { useId, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, SubmitEvent } from "react";

import { L } from "../../../shared/lang";
import { textsOf, withWords } from "../../../shared/proposal-edits";
import type {
  EditableProposal,
  ProposalText,
  ProposalTexts,
} from "../../../shared/proposal-edits";

// The proposal as it would run with the person's words, and those words.
export interface OwnWords {
  proposal: EditableProposal;
  texts: ProposalTexts;
}

export interface ProposalEditorProps {
  editable: EditableProposal;
  onCancel: () => void;
  onType: (typed: ProposalTexts) => void;
  // Nothing: the text is the agent's own again.
  onUse: (words: OwnWords | undefined) => void;
  // Every text of the proposal, as it reads in the fields.
  typed: ProposalTexts;
}

const labelOf = ({ at, label }: ProposalText): string => {
  switch (at) {
    case "name": {
      return L("ui.toolApprovals.fieldName");
    }
    case "topic": {
      return L("ui.toolApprovals.fieldTopic");
    }
    case "title": {
      return L("ui.toolApprovals.fieldTitle");
    }
    case "notes": {
      return L("ui.toolApprovals.fieldNotes");
    }
    default: {
      return label ?? at;
    }
  }
};

// The first text that can't be used, if one can't by itself. A text it lacks is
// never sent: each field has its own.
const wrongIn = (
  editable: EditableProposal,
  fields: readonly ProposalText[],
  typed: ProposalTexts
): number =>
  fields.findIndex(
    ({ at }) => withWords(editable, { [at]: typed[at] ?? "" }) === undefined
  );

// Why not, for the person to put right.
const reasonFor = (field: ProposalText | undefined): string =>
  field?.at === "name"
    ? L("ui.toolApprovals.cantUseName")
    : L("ui.toolApprovals.cantUseText");

export function ProposalEditor({
  editable,
  onCancel,
  onType,
  onUse,
  typed,
}: ProposalEditorProps): ReactNode {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const fields = textsOf(editable);
  // The field that can't be used: -1 when it is all of them together.
  const [wrong, setWrong] = useState<number>();

  const write = (at: string, text: string): void => {
    setWrong(undefined);
    onType({ ...typed, [at]: text });
  };
  const press = (e: KeyboardEvent): void => {
    if (e.key === "Escape" && !e.nativeEvent.isComposing) {
      e.stopPropagation();
      onCancel();
    }
  };
  const submit = (e: SubmitEvent): void => {
    e.preventDefault();
    const next = withWords(editable, typed);
    if (next === undefined) {
      const at = wrongIn(editable, fields, typed);
      setWrong(at);
      const inputs =
        form.current?.querySelectorAll<HTMLElement>("input, textarea");
      [...(inputs ?? [])][at]?.focus();
      return;
    }
    onUse(Object.keys(next.texts).length === 0 ? undefined : next);
  };

  return (
    <form
      aria-label={L("ui.toolApprovals.edit")}
      className="proposal-editor"
      onSubmit={submit}
      ref={form}
    >
      {editable.tool === "service_propose" && (
        <p className="approval__why">{L("ui.toolApprovals.editServiceHint")}</p>
      )}
      <div className="proposal-editor__fields">
        {fields.map((field, i) => {
          const own = {
            ...(wrong === i
              ? { "aria-describedby": `${id}why`, "aria-invalid": true }
              : {}),
            id: `${id}${field.at}`,
            maxLength: field.max,
            onKeyDown: press,
            value: typed[field.at] ?? "",
          };
          return (
            <div className="field" key={field.at}>
              <label className="field__label" htmlFor={own.id}>
                {labelOf(field)}
              </label>
              {field.lines ? (
                <textarea
                  {...own}
                  onChange={(e) => {
                    write(field.at, e.target.value);
                  }}
                  rows={2}
                />
              ) : (
                <input
                  {...own}
                  onChange={(e) => {
                    write(field.at, e.target.value);
                  }}
                  type="text"
                />
              )}
            </div>
          );
        })}
      </div>
      {wrong !== undefined && (
        <p className="approval__unconfirmed" id={`${id}why`} role="alert">
          {reasonFor(fields[wrong])}
        </p>
      )}
      <div className="approval__actions">
        <button className="btn btn--primary approval__approve" type="submit">
          {L("ui.toolApprovals.useText")}
        </button>
        <button className="btn" onClick={onCancel} type="button">
          {L("ui.dialogs.cancel")}
        </button>
      </div>
    </form>
  );
}
