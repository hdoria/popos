// Who answers in a channel on PostgreSQL when a message mentions no one (docs/postgres-agents.md): the choice in the
// channel's settings, what the field says of it and, on an answer, why it was that agent.
import { useId } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import type {
  Agent,
  ChannelAnswers,
  Conversation,
  Message,
} from "../../../shared/types";
import { call } from "../rpc";
import { serves } from "../served";
import {
  agentById,
  isReleased,
  mentionsOnly,
  repliesOf,
  useStore,
} from "../store";
import type { State } from "../store";

import "../channel-answers.css";

export interface Answering {
  answers: ChannelAnswers;
  agentId?: string;
}

type Channel = Pick<Conversation, "answers" | "kind" | "lead" | "members">;

// Those who can lead it: fixed there, released to the team and not set aside.
const leads = (s: Pick<State, "agents">, conv: Channel): Agent[] =>
  s.agents.filter(
    (a) => conv.members.includes(a.id) && isReleased(a) && !a.archived
  );

// What the channel does now. One where nobody chose answers only who is mentioned, except that someone alone in the
// installation hears from the one agent fixed there.
export const answeringIn = (
  s: Pick<State, "agents" | "people">,
  conv: Channel
): Answering => {
  if (conv.answers !== undefined) {
    return {
      answers: conv.answers,
      ...(conv.lead === undefined ? {} : { agentId: conv.lead }),
    };
  }
  const [only, ...others] = leads(s, conv);
  return only && others.length === 0 && !mentionsOnly(s)
    ? { agentId: only.id, answers: "lead" }
    : { answers: "mention" };
};

// After the window's other changes. Sent when it isn't the channel's choice yet, even if it is what happens there by
// default: chosen, it stays that way as people come and go.
export const saveAnswering = async (
  conv: Pick<Conversation, "answers" | "id" | "lead">,
  next: Answering | undefined,
  others: Promise<void>
): Promise<void> => {
  await others;
  if (
    next !== undefined &&
    (conv.answers !== next.answers || conv.lead !== next.agentId)
  ) {
    await call("setChannelAnswers", { id: conv.id, ...next });
  }
};

export const ChannelAnswersField = ({
  conv,
  now,
  onChange,
  picked,
}: {
  conv: Conversation;
  now: Answering;
  onChange: (next: Answering) => void;
  // What this person chose here, before saving.
  picked: Answering | undefined;
}): ReactNode => {
  const value = picked ?? now;
  const title = useId();
  const agents = useStore((s) => s.agents);
  const options = leads({ agents }, conv);
  const lead = agents.find((a) => a.id === value.agentId);
  const led = value.answers === "lead";
  const undecided = conv.answers === undefined && picked === undefined;
  // The lead it has may be one this person doesn't see, or one set aside since.
  const away = led && !options.some((a) => a.id === value.agentId);
  const choices = [
    {
      about: L("ui.channelAnswers.mentionAbout"),
      answers: "mention",
      label: L("ui.channelAnswers.mention"),
    },
    {
      about: L("ui.channelAnswers.leadAbout"),
      answers: "lead",
      label: L("ui.channelAnswers.lead"),
    },
  ] as const;
  const pick = (answers: ChannelAnswers): void => {
    if (answers === value.answers) {
      onChange(value);
      return;
    }
    const [first] = options;
    onChange(
      answers === "lead" && first
        ? { agentId: first.id, answers }
        : { answers: "mention" }
    );
  };
  return (
    <div className="field">
      <span className="field__label" id={title}>
        {L("ui.channelAnswers.title")}
      </span>
      <div aria-labelledby={title} className="choices" role="radiogroup">
        {choices.map((c) => (
          <button
            aria-checked={value.answers === c.answers}
            className={`choice ${value.answers === c.answers ? "is-on" : ""}`}
            disabled={c.answers === "lead" && !led && options.length === 0}
            key={c.answers}
            onClick={() => {
              pick(c.answers);
            }}
            role="radio"
            type="button"
          >
            <b>{c.label}</b>
            <small>{c.about}</small>
          </button>
        ))}
      </div>
      {led && (
        <select
          aria-label={L("ui.channelAnswers.which")}
          className="channel-answers__lead"
          onChange={(e) => {
            onChange({ agentId: e.target.value, answers: "lead" });
          }}
          value={value.agentId ?? ""}
        >
          {away && (
            <option disabled value={value.agentId ?? ""}>
              {lead
                ? L("ui.channelAnswers.archived", { name: lead.name })
                : L("ui.channelAnswers.unseen")}
            </option>
          )}
          {options.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      )}
      {undecided && (
        <span className="hint">{L("ui.channelAnswers.undecided")}</span>
      )}
      <span className="hint">
        {!led && options.length === 0
          ? L("ui.channelAnswers.noAgents")
          : L("ui.channelAnswers.cost")}
      </span>
    </div>
  );
};

// What the field of a channel says of a message that mentions no one, once someone chose who answers there. Undefined
// where the usual words hold: nobody chose, or its lead is not one this person can hear from now.
export const useAnswersHint = (conversationId: string): string | undefined => {
  const chosen = useStore((s) => {
    const conv = s.conversations.find((c) => c.id === conversationId);
    return conv?.answers !== undefined && serves("setChannelAnswers")
      ? (leads(s, conv).find((a) => a.id === conv.lead)?.name ?? "")
      : undefined;
  });
  if (chosen === undefined) {
    return undefined;
  }
  return chosen === ""
    ? L("ui.conversation.agentRepliesOnlyWhenYouIt")
    : L("ui.channelAnswers.hint", { name: chosen });
};

// Whether the lead goes on in that thread without an @: only in one it answered in (channel-routing.ts).
export const useLeadGoesOn = (
  conversationId: string,
  threadId: string | undefined
): boolean =>
  useStore((s) => {
    const lead = s.conversations.find((c) => c.id === conversationId)?.lead;
    return (
      threadId !== undefined &&
      lead !== undefined &&
      repliesOf(s, conversationId, threadId).some(
        (m) =>
          m.author.kind === "agent" &&
          m.author.id === lead &&
          m.deletedAt === undefined
      )
    );
  });

// Beside the time of an answer nobody asked that agent for.
export const PickedReason = ({ message }: { message: Message }): ReactNode => {
  const name = useStore((s) =>
    message.author.kind === "agent"
      ? agentById(s, message.author.id)?.name
      : undefined
  );
  if (message.picked === undefined || message.deletedAt !== undefined) {
    return null;
  }
  return (
    <span
      className="channel-answers__why"
      title={L("ui.channelAnswers.whyAbout", {
        name: name ?? L("ui.postgresAgents.theAgent"),
      })}
    >
      {L("ui.channelAnswers.why")}
    </span>
  );
};
