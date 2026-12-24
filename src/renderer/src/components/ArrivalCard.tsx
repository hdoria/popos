// Over the team's channel, for someone an invite just brought
// (src/shared/arrival.ts): who invited them, and the agents that answer them,
// each with its conversation a click away. It goes away once they write
// something, anywhere, or close it.
import { useEffect, useId, useRef } from "react";
import type { ReactNode } from "react";

import type { Arrival } from "../../../shared/arrival";
import { L } from "../../../shared/lang";
import type { Agent, Person } from "../../../shared/types";
import { useAgentsOff } from "../agents-off";
import {
  endArrival,
  openPair,
  openSetupAgent,
  settleArrival,
  toast,
  useStore,
  youPerson,
} from "../store";
import { message } from "./Invite";
import { AgentAvatar, Icon } from "./ui";

import "../arrival-card.css";

// The others are in the sidebar.
const SHOWN = 4;

// Who answers them, read again when anything that decides it changes: an AI,
// an agent or its choice of AI, what people may do. In the app itself, as the
// agent's own conversation asks for it too (StarterQuestions.tsx).
export const useArrivalNews = (): void => {
  // Null without a card, so the app isn't drawn again for news of these.
  const ai = useStore((s) => (s.arrival === null ? null : s.aiRev));
  const agents = useStore((s) => (s.arrival === null ? null : s.agents));
  const people = useStore((s) => (s.arrival === null ? null : s.people));
  const seen = useRef({ agents, ai, people });
  useEffect(() => {
    const last = seen.current;
    seen.current = { agents, ai, people };
    // The card itself coming or going is no news.
    const same =
      last.ai === ai && last.agents === agents && last.people === people;
    if (last.ai !== null && ai !== null && !same) {
      // They asked for nothing, so nothing is said: the list stays as it is
      // until the next change or the next page.
      settleArrival().catch(() => null);
    }
  }, [agents, ai, people]);
};

// Someone who sees no channel has no card: the conversation they open says
// where to start on its own.
export const useArrivalHere = (conversationId: string): boolean =>
  useStore(
    (s) =>
      s.arrival !== null &&
      s.conversations.find(
        (c) => c.kind === "channel" && c.pair !== true && c.archived !== true
      )?.id === conversationId
  );

const Agents = ({ agents }: { agents: readonly Agent[] }): ReactNode => (
  <>
    <ul className="arrival-card__agents">
      {agents.slice(0, SHOWN).map((agent) => (
        <li key={agent.id}>
          <span aria-hidden>
            <AgentAvatar agent={agent} size={32} still />
          </span>
          <span className="arrival-card__who">
            <strong>{agent.name}</strong>
            {agent.role !== undefined && (
              <span className="muted small">{agent.role}</span>
            )}
          </span>
          <button
            aria-label={L("ui.arrivalCard.talkWith", { name: agent.name })}
            className="btn"
            onClick={() => {
              void openSetupAgent(agent.id);
            }}
            type="button"
          >
            {L("ui.arrivalCard.talk")}
          </button>
        </li>
      ))}
    </ul>
    {agents.length > SHOWN && (
      <p className="muted small">{L("ui.arrivalCard.more")}</p>
    )}
    <p className="arrival-card__rule muted small">
      <Icon name="lock" size={14} />
      <span>{L("ui.arrivalCard.whoReads")}</span>
    </p>
  </>
);

const greet = async (personId: string): Promise<void> => {
  try {
    await openPair(personId);
  } catch (error) {
    toast(message(error));
  }
};

const Greeting = ({
  person,
  primary,
}: {
  person: Person;
  primary: boolean;
}): ReactNode => (
  <button
    className={primary ? "btn btn--primary" : "btn"}
    onClick={() => {
      void greet(person.id);
    }}
    type="button"
  >
    {L(primary ? "ui.arrivalCard.talkTo" : "ui.arrivalCard.sayHi", {
      name: person.name,
    })}
  </button>
);

const Card = ({ arrival }: { arrival: Arrival }): ReactNode => {
  const heading = useId();
  const you = useStore((s) => youPerson(s)?.name ?? "");
  const people = useStore((s) => s.people);
  const seen = useStore((s) => s.agents);
  const off = useAgentsOff() !== undefined;
  const by = people.find((p) => p.id === arrival.byId);
  const agents = off
    ? []
    : arrival.agentIds.flatMap(
        (id) => seen.find((a) => a.id === id && !a.archived) ?? []
      );
  // Whoever can do something about it: a member who invited them can't.
  const runs =
    by !== undefined && by.role !== "member"
      ? by
      : people.find((p) => p.role === "owner");
  const none = agents.length === 0;
  const greets = none ? runs : by;
  const [first = ""] = you.trim().split(/\s+/u);
  return (
    <section aria-labelledby={heading} className="arrival-card">
      <h2 id={heading}>{L("ui.arrivalCard.title", { name: first })}</h2>
      <p aria-live="polite" className="arrival-card__lead">
        {by !== undefined && (
          <>{L("ui.arrivalCard.invitedBy", { name: by.name })} </>
        )}
        {none ? L("ui.arrivalCard.none") : L("ui.arrivalCard.start")}
      </p>
      {!none && <Agents agents={agents} />}
      <footer>
        {greets !== undefined && <Greeting person={greets} primary={none} />}
        <button
          className="btn btn--ghost"
          onClick={() => {
            endArrival();
            document
              .querySelector<HTMLElement>(".conversation .composer textarea")
              ?.focus();
          }}
          type="button"
        >
          {L("ui.modal.close")}
        </button>
      </footer>
    </section>
  );
};

export const ArrivalCard = ({
  conversationId,
}: {
  conversationId: string;
}): ReactNode => {
  const here = useArrivalHere(conversationId);
  const arrival = useStore((s) => s.arrival);
  return here && arrival !== null ? <Card arrival={arrival} /> : null;
};
