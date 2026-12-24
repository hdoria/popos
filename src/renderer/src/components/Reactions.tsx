// The reactions to a message, where a team talks (docs/postgres-message-reactions.md): the ones it has, under it, each
// with how many put it there, and the button that puts one and lists who reacted. PostgreSQL only.
import { useRef } from "react";
import type { ReactNode } from "react";

import { L, locale } from "../../../shared/lang";
import { REACTIONS } from "../../../shared/reactions";
import type { MessageReaction } from "../../../shared/reactions";
import type { Message } from "../../../shared/types";
import { react } from "../reactions";
import { onPostgres, serves } from "../served";
import { personName, useStore } from "../store";
import type { State } from "../store";
import { Popover } from "./Popover";
import { Icon } from "./ui";

const NONE: MessageReaction[] = [];

const channelOf = (s: State, message: Message) =>
  s.conversations.find(
    (c) => c.id === message.conversationId && c.kind === "channel"
  );

// Whether this message takes reactions here: from a person or an agent, where other people read it, and not deleted.
export const reactable = (s: State, message: Message): boolean =>
  onPostgres() &&
  serves("react") &&
  message.deletedAt === undefined &&
  (message.author.kind === "person" || message.author.kind === "agent") &&
  channelOf(s, message) !== undefined;

// Who put it there, the reader last.
const namesOf = (s: State, { people }: MessageReaction): string => {
  const others = people
    .filter((id) => id !== s.you)
    .map((id) => personName(s, id));
  return new Intl.ListFormat(locale()).format(
    others.length < people.length ? [...others, L("ui.reactions.you")] : others
  );
};

// One the message has: pressing it puts mine there, or takes it back.
function Reaction({
  frozen,
  message,
  reaction,
}: {
  frozen: boolean;
  message: Message;
  reaction: MessageReaction;
}): ReactNode {
  const { emoji, people } = reaction;
  const { mine, names } = useStore((s) => ({
    mine: s.you !== undefined && people.includes(s.you),
    names: namesOf(s, reaction),
  }));
  return (
    <button
      type="button"
      className="reaction"
      title={names}
      aria-label={`${emoji} ${people.length}: ${names}`}
      aria-pressed={mine}
      disabled={frozen && !mine}
      onClick={({ currentTarget }) => {
        void react(message.id, emoji, !mine);
        // Only mine: it goes with this, so the keyboard moves on to the button that puts one.
        if (mine && people.length === 1) {
          currentTarget
            .closest("[data-id]")
            ?.querySelector<HTMLElement>(".reaction-tools button")
            ?.focus();
        }
      }}
    >
      <span className="reaction__emoji">{emoji}</span>
      {people.length}
    </button>
  );
}

// The ones it has. Nothing new is put in a channel set aside: there, only taking mine back.
export function ReactionRow({ message }: { message: Message }): ReactNode {
  const frozen = useStore((s) => channelOf(s, message)?.archived === true);
  const { reactions = NONE } = message;
  if (reactions.length === 0) {
    return null;
  }
  return (
    <div className="reactions" role="group" aria-label={L("ui.reactions.list")}>
      {reactions.map((reaction) => (
        <Reaction
          key={reaction.emoji}
          frozen={frozen}
          message={message}
          reaction={reaction}
        />
      ))}
    </div>
  );
}

function WhoReacted({
  reactions,
}: {
  reactions: MessageReaction[];
}): ReactNode {
  const names = useStore((s) => reactions.map((r) => namesOf(s, r)));
  return (
    <ul className="reaction-who" aria-label={L("ui.reactions.who")}>
      {reactions.map(({ emoji }, i) => (
        <li key={emoji}>
          <span className="reaction__emoji">{emoji}</span>
          <span>{names[i]}</span>
        </li>
      ))}
    </ul>
  );
}

// The button among the message's own tools: the ones to choose from, and who reacted. In a channel set aside, only who.
export function ReactionTools({
  end,
  message,
}: {
  // On the right side of the conversation: its panel opens to the left.
  end: boolean;
  message: Message;
}): ReactNode {
  const box = useRef<HTMLSpanElement>(null);
  const { reactions = NONE } = message;
  const { frozen, you } = useStore((s) => ({
    frozen: channelOf(s, message)?.archived === true,
    you: s.you ?? "",
  }));
  if (frozen && reactions.length === 0) {
    return null;
  }
  return (
    <span ref={box} className="reaction-tools">
      <Popover
        className="msg__copy"
        label={<Icon name="smile" size={15} />}
        panelClass={`reaction-pop ${end ? "popover__panel--end" : ""}`}
        title={L(frozen ? "ui.reactions.who" : "ui.reactions.react")}
      >
        {(close) => (
          <>
            {!frozen && (
              <div className="reaction-pick">
                {REACTIONS.map((emoji) => {
                  const mine = reactions.some(
                    (r) => r.emoji === emoji && r.people.includes(you)
                  );
                  return (
                    <button
                      key={emoji}
                      type="button"
                      className="reaction__emoji"
                      aria-pressed={mine}
                      onClick={() => {
                        void react(message.id, emoji, !mine);
                        close();
                        // The one just pressed is gone: back to the button that opened it.
                        box.current?.querySelector("button")?.focus();
                      }}
                    >
                      {emoji}
                    </button>
                  );
                })}
              </div>
            )}
            {reactions.length > 0 && <WhoReacted reactions={reactions} />}
          </>
        )}
      </Popover>
    </span>
  );
}

// In the light mode: the ones it has and the button that puts one, side by side under the message.
export function LeveReactions({
  end,
  message,
  tools,
}: {
  end: boolean;
  message: Message;
  // What else its author does with it, on the same line (OwnMessageTools).
  tools?: ReactNode;
}): ReactNode {
  const has = (message.reactions?.length ?? 0) > 0;
  return (
    <div className={`lvm__reactions ${has ? "has-reactions" : ""}`}>
      <ReactionRow message={message} />
      <ReactionTools message={message} end={end} />
      {tools !== undefined && <span className="lvm__tools">{tools}</span>}
    </div>
  );
}
