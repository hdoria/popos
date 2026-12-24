// Archiving an agent on PostgreSQL, bringing it back, and deleting an archived
// one for good. Each asks first, and the server checks again.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import type { Agent } from "../../../shared/types";
import { useAgentAccess } from "../postgres-agents";
import { call } from "../rpc";
import { onPostgres, serves } from "../served";
import { agentById, navigate, openDialog, useStore, youPerson } from "../store";
import { message } from "./Invite";
import { Modal } from "./Modal";
import { Icon } from "./ui";

// Managing agents can be delegated to a member. Permanent deletion cannot.
export function useCanDeleteAgents(): boolean {
  const role = useStore((s) => youPerson(s)?.role);
  return (
    onPostgres() &&
    serves("deleteAgent") &&
    (role === "owner" || role === "admin")
  );
}

// An archived agent has nothing to change but its archive.
export const openAgentSettings = ({
  archived,
  id,
}: Pick<Agent, "archived" | "id">): void => {
  if (archived) {
    openDialog({ agentId: id, kind: "agent-archive" });
  } else {
    navigate({ id, kind: "agent" });
  }
};

type Step = "archive" | "delete" | "restore";

const wordsOf = (
  step: Step,
  { name }: Agent
): { body: string; confirm: string; title: string } => {
  if (step === "delete") {
    return {
      body: L("ui.postgresAgents.deleteBody"),
      confirm: L("ui.postgresAgents.deleteConfirm"),
      title: L("ui.postgresAgents.deleteTitle", { name }),
    };
  }
  return step === "restore"
    ? {
        body: L("ui.postgresAgents.restoreBody"),
        confirm: L("ui.dialogs.reactivate"),
        title: L("ui.postgresAgents.restoreTitle", { name }),
      }
    : {
        body: L("ui.postgresAgents.archiveBody"),
        confirm: L("ui.pages.archiveName2", { name }),
        title: L("ui.pages.archiveName", { name }),
      };
};

const plain = (text: string): string => text.trim().toLowerCase();

export function AgentArchiveDialog({
  id,
  onClose,
}: {
  id: string;
  onClose: () => void;
}): ReactNode {
  const agent = useStore((s) => agentById(s, id));
  const manages = useAgentAccess()?.manage === true;
  const [step, setStep] = useState<Step>(
    agent?.archived === true ? "restore" : "archive"
  );
  // What it was when this opened.
  const archived = step !== "archive";
  const [typed, setTyped] = useState("");
  const [refusal, setRefusal] = useState<string>();
  const [sending, setSending] = useState(false);
  const submitted = useRef(false);
  const deleting = step === "delete";
  const canDelete = useCanDeleteAgents() && archived;
  // Another tab can retire or restore this agent while this is open. Never
  // reverse the action under the person's cursor.
  const stale =
    !manages ||
    !serves("archiveAgent") ||
    agent === undefined ||
    agent.deleted === true ||
    agent.archived !== archived ||
    (deleting && !canDelete);
  useEffect(() => {
    if (stale) {
      onClose();
    }
  }, [stale, onClose]);
  // A pushed change can close this before the server answers. Leave the next
  // dialog alone.
  useEffect(
    () => () => {
      submitted.current = false;
    },
    []
  );
  if (stale) {
    return null;
  }

  const words = wordsOf(step, agent);
  const blocked = deleting && plain(typed) !== plain(agent.name);
  const cancel = (): void => {
    if (!submitted.current) {
      onClose();
    }
  };
  const confirm = async (): Promise<void> => {
    if (submitted.current || blocked) {
      return;
    }
    submitted.current = true;
    setSending(true);
    try {
      await (deleting
        ? call("deleteAgent", { id })
        : call("archiveAgent", { archived: !archived, id }));
      if (submitted.current) {
        onClose();
      }
    } catch (error) {
      submitted.current = false;
      setSending(false);
      setRefusal(message(error));
    }
  };
  return (
    <Modal onClose={cancel} title={words.title}>
      <p className="muted small">@{agent.handle}</p>
      <p className="small modal__lead">{words.body}</p>
      {deleting && (
        <label className="field">
          <span className="small">
            {L("ui.dialogs.typeTypetoconfirmToConfirm", {
              typeToConfirm: agent.name,
            })}
          </span>
          <input
            // oxlint-disable-next-line jsx-a11y/no-autofocus -- the one thing to do in a window that just opened
            autoFocus
            disabled={sending}
            onChange={(event) => {
              setTyped(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                void confirm();
              }
            }}
            spellCheck={false}
            type="text"
            value={typed}
          />
        </label>
      )}
      {refusal !== undefined && (
        <p className="field__error" role="alert">
          {refusal}
        </p>
      )}
      <footer className="modal__foot row--wrap">
        {canDelete && !deleting && (
          <button
            className="btn btn--ghost btn--sm"
            disabled={sending}
            onClick={() => {
              setRefusal(undefined);
              setStep("delete");
            }}
            type="button"
          >
            <Icon name="trash" size={14} /> {L("ui.dialogs.deleteForGood")}
          </button>
        )}
        <span className="grow" />
        <button
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- the safe answer has the focus
          autoFocus={!deleting}
          className="btn btn--ghost btn--sm"
          disabled={sending}
          onClick={cancel}
          type="button"
        >
          {L("ui.dialogs.cancel")}
        </button>
        <button
          className={`btn btn--sm ${deleting ? "btn--danger" : "btn--primary"}`}
          disabled={sending || blocked}
          onClick={() => {
            void confirm();
          }}
          type="button"
        >
          {words.confirm}
        </button>
      </footer>
    </Modal>
  );
}
