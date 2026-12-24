// Audio and video calls in a conversation (docs/postgres-calls.md): who may
// start one, enter, leave and decline, and what the others hear of it. Between
// two people the other one is called for a while; in a channel nobody is, and
// whoever reads it enters when they want.
//
// Each change happens in the conversation's turn and holds its row, so it waits
// for a removal of people in progress there. The room where the media goes is
// made and closed outside of it: a media server that is slow or down holds up
// no message. Until a room is confirmed gone its conversation opens no other
// call, and closing it is tried again, also after a restart.
import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import { AdministrationRefusal } from "../../shared/administration";
import { CALLS, lasts } from "../../shared/calls";
import type { Call, CallEnd, CallPerson } from "../../shared/calls";
import { L } from "../../shared/lang";
import type { Conversation, Person } from "../../shared/types";
import { permissionsIn, shareAdministration } from "./administration";
import { callIn, markEnding, seat, toCall } from "./call-store";
import type { Caller, StoredCall } from "./call-store";
import { systemLine } from "./channel-keeper";
import { setAsideError } from "./channel-keeping";
import { conversationEvents, place, reach, readers } from "./chat";
import type { ChatDelivery, PostgresChat } from "./chat";
import { sees } from "./opening";
import { Refusal } from "./refusal";

// Where the media of a call goes. Each call here has a time limit of its own.
export interface CallRooms {
  // Resolves only once the room is gone, or if it never was.
  close: (callId: string) => Promise<void>;
  open: (callId: string) => Promise<void>;
}

interface Options {
  // A room that could not be made or closed.
  failed?: (error: unknown) => void;
  now?: () => number;
  // How often what is late or left behind is looked at.
  sweepMs?: number;
}

type Place = Awaited<ReturnType<typeof place>>;

// The call and where it is, for someone about to change it.
interface Here {
  at: Place;
  call: StoredCall;
  conversation: Conversation;
}

interface Ending {
  missed: CallPerson[];
  why: CallEnd;
}

type Found =
  | { call: Call; kind: "entered" }
  | { id: string; kind: "being-made" }
  | { kind: "ours" };

const ringing = (person: CallPerson): boolean => "ringsUntil" in person;

// The same to whoever doesn't read the conversation as when there is no call.
const gone = (): never => {
  throw new Refusal(L("core.calls.gone"));
};

const tell = (here: Here, event: ChatDelivery["event"]): ChatDelivery[] =>
  readers(here.at, here.conversation).map(({ id }) => ({ event, to: id }));

// The call as it is now, to everyone who reads the conversation.
async function changed(
  c: PoolClient,
  here: Here
): Promise<{ call: Call; events: ChatDelivery[] }> {
  const now = await callIn(c, here.conversation.id);
  const call = toCall(now ?? here.call);
  const { conversationId } = call;
  return { call, events: tell(here, { call, conversationId, type: "call" }) };
}

// Whether this person takes part in calls here: they read the conversation, and
// may speak in it.
async function mayCall(
  c: PoolClient,
  person: Person,
  conversation: Conversation
): Promise<void> {
  if (conversation.kind === "dm") {
    throw new Refusal(L("core.calls.notHere"));
  }
  if (conversation.archived === true) {
    throw new Refusal(setAsideError());
  }
  const permissions = await permissionsIn(c, person.id);
  if (!permissions.includes("post")) {
    throw new AdministrationRefusal("not-allowed", L("core.calls.notAllowed"));
  }
}

// Who starts a call, confirmed, and the conversation, held until the change
// commits.
async function starting(
  c: PoolClient,
  who: Caller,
  conversationId: string
): Promise<{ at: Place; conversation: Conversation }> {
  await shareAdministration(c);
  const at = await place(c, who.personId, conversationId, "FOR NO KEY UPDATE");
  const [person, conversation] = reach(at);
  await mayCall(c, person, conversation);
  if (conversation.pair === true && readers(at, conversation).length < 2) {
    throw new Refusal(L("core.calls.nobody"));
  }
  return { at, conversation };
}

export class PostgresCalls {
  private readonly pool: Pool;
  private readonly chat: PostgresChat;
  private readonly rooms: CallRooms;
  private readonly options: Options;
  // The calls being made by this process, until each is open or given up.
  private readonly making = new Map<string, Promise<unknown>>();
  // The rooms being closed now.
  private readonly closing = new Map<string, Promise<void>>();
  private sweeping: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    pool: Pool,
    chat: PostgresChat,
    rooms: CallRooms,
    options: Options = {}
  ) {
    this.pool = pool;
    this.chat = chat;
    this.rooms = rooms;
    this.options = options;
  }

  // Looks now at what a stopped server left, then every so often.
  async start(): Promise<void> {
    await this.sweep();
    this.timer = setInterval(() => {
      void this.sweep();
    }, this.options.sweepMs ?? 5000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.sweeping;
    await Promise.allSettled(this.making.values());
    await Promise.all(this.closing.values());
  }

  // Starts a call in this conversation, or enters the one there is.
  async startCall(who: Caller, conversationId: string): Promise<Call> {
    const id = randomUUID();
    const making = this.make(id, who, conversationId);
    this.making.set(id, making);
    try {
      return await making;
    } finally {
      this.making.delete(id);
    }
  }

  async joinCall(who: Caller, callId: string): Promise<Call> {
    let joined: Call | undefined;
    await this.change(callId, who.personId, async (c, here) => {
      const { person } = here.at;
      if (!person || !sees(person, here.conversation, here.at.ownerId)) {
        return [];
      }
      await mayCall(c, person, here.conversation);
      await seat(c, callId, who, this.now());
      const { call, events } = await changed(c, here);
      joined = call;
      return events;
    });
    return joined ?? gone();
  }

  // Only with the device that is in it: one they entered with later stays.
  async leaveCall(who: Caller, callId: string): Promise<void> {
    await this.change(callId, who.personId, async (c, here) => {
      const { rowCount } = await c.query(
        `DELETE FROM call_people WHERE call_id = $1 AND person_id = $2
            AND joined_at IS NOT NULL AND device IS NOT DISTINCT FROM $3`,
        [callId, who.personId, who.device ?? null]
      );
      return rowCount === 0
        ? []
        : await this.without(c, here, (rest) => {
            const missed = rest.filter(ringing);
            return { missed, why: missed.length > 0 ? "missed" : "over" };
          });
    });
  }

  async declineCall(personId: string, callId: string): Promise<void> {
    await this.change(callId, personId, async (c, here) => {
      const { rowCount } = await c.query(
        "DELETE FROM call_people WHERE call_id = $1 AND person_id = $2 AND rings_until IS NOT NULL",
        [callId, personId]
      );
      return rowCount === 0
        ? []
        : await this.without(c, here, () => ({ missed: [], why: "declined" }));
    });
  }

  // Ends the calls nobody answered, gives up the ones a stopped server was
  // making, and tries again to close the rooms that are still there. What fails
  // waits for the next time.
  async sweep(): Promise<void> {
    this.sweeping ??= this.look().finally(() => {
      this.sweeping = undefined;
    });
    await this.sweeping;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async look(): Promise<void> {
    await this.attempt(async () => {
      const { rows } = await this.pool.query<{ call_id: string }>(
        "SELECT DISTINCT call_id FROM call_people WHERE rings_until <= $1",
        [this.now()]
      );
      await Promise.all(
        rows.map(async ({ call_id: id }) => {
          await this.attempt(async () => {
            await this.unanswered(id);
          });
        })
      );
    });
    await this.attempt(async () => {
      // Asked before looking at what this process is making, which is noted there
      // before its row is written.
      const opening = await this.pool.query<{ id: string }>(
        "SELECT id FROM calls WHERE state = 'opening'"
      );
      await this.pool.query(
        "UPDATE calls SET state = 'ending' WHERE state = 'opening' AND id = ANY($1)",
        [this.notBeingMade(opening.rows)]
      );
      const ending = await this.pool.query<{ id: string }>(
        "SELECT id FROM calls WHERE state = 'ending'"
      );
      await Promise.all(
        this.notBeingMade(ending.rows).map(async (id) => {
          await this.close(id);
        })
      );
    });
  }

  // A room this process is still making is closed by whoever makes it: closed
  // before it is there, it would be left with nothing to remember it by.
  private notBeingMade(rows: { id: string }[]): string[] {
    return rows.map(({ id }) => id).filter((id) => !this.making.has(id));
  }

  private async attempt(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.options.failed?.(error);
    }
  }

  private async unanswered(callId: string): Promise<void> {
    await this.change(callId, "", async (c, here) => {
      const now = this.now();
      const missed = here.call.people.filter(
        (p) => "ringsUntil" in p && p.ringsUntil <= now
      );
      const { rowCount } = await c.query(
        "DELETE FROM call_people WHERE call_id = $1 AND person_id = ANY($2)",
        [callId, missed.map((p) => p.id)]
      );
      return rowCount === 0
        ? []
        : await this.without(c, here, () => ({ missed, why: "missed" }));
    });
  }

  private async make(
    id: string,
    who: Caller,
    conversationId: string
  ): Promise<Call> {
    let found = await this.findOrMake(id, who, conversationId);
    if (found.kind === "being-made") {
      // Two of them called at once: the second enters the first one's.
      await Promise.allSettled([this.making.get(found.id)]);
      found = await this.findOrMake(id, who, conversationId);
    }
    if (found.kind === "being-made") {
      throw new Refusal(L("core.calls.starting"));
    }
    if (found.kind === "entered") {
      return found.call;
    }
    try {
      await this.rooms.open(id);
    } catch (error) {
      this.options.failed?.(error);
      await this.giveUp(id);
      throw new Refusal(L("core.calls.couldntStart"));
    }
    try {
      return await this.announce(id, who, conversationId);
    } catch (error) {
      await this.giveUp(id);
      throw error;
    }
  }

  private async findOrMake(
    id: string,
    who: Caller,
    conversationId: string
  ): Promise<Found> {
    let found: Found = { kind: "ours" };
    await this.chat.changeChannel(conversationId, async (c) => {
      const { at, conversation } = await starting(c, who, conversationId);
      const call = await callIn(c, conversationId);
      if (call?.state === "ending") {
        throw new Refusal(L("core.calls.ending"));
      }
      if (call?.state === "opening") {
        found = { id: call.id, kind: "being-made" };
        return [];
      }
      if (call) {
        await seat(c, call.id, who, this.now());
        const now = await changed(c, { at, call, conversation });
        found = { call: now.call, kind: "entered" };
        return now.events;
      }
      await c.query(
        "INSERT INTO calls (id, conversation_id, state, started_by, started_at) VALUES ($1, $2, 'opening', $3, $4)",
        [id, conversationId, who.personId, this.now()]
      );
      return [];
    });
    return found;
  }

  // Its room is ready: whoever called is in it, and the others hear of it. Much
  // may have changed meanwhile, so everything is checked again.
  private async announce(
    id: string,
    who: Caller,
    conversationId: string
  ): Promise<Call> {
    let started: Call | undefined;
    await this.chat.changeChannel(conversationId, async (c) => {
      const { at, conversation } = await starting(c, who, conversationId);
      const call = await callIn(c, conversationId);
      if (call?.id !== id || call.state !== "opening") {
        return [];
      }
      const now = this.now();
      await c.query(
        "UPDATE calls SET state = 'open', started_at = $2 WHERE id = $1",
        [id, now]
      );
      await seat(c, id, who, now);
      if (conversation.pair === true) {
        const others = readers(at, conversation)
          .map((p) => p.id)
          .filter((other) => other !== who.personId);
        await c.query(
          "INSERT INTO call_people (call_id, person_id, rings_until) SELECT $1, unnest($2::text[]), $3",
          [id, others, now + CALLS.ringMs]
        );
      }
      const told = await changed(c, { at, call, conversation });
      started = told.call;
      return told.events;
    });
    return started ?? gone();
  }

  // A change of an open call, in its conversation's turn. One that is over, or
  // never was, changes nothing.
  private async change(
    callId: string,
    personId: string,
    fn: (c: PoolClient, here: Here) => Promise<ChatDelivery[]>
  ): Promise<void> {
    const { rows } = await this.pool.query<{ conversation_id: string }>(
      "SELECT conversation_id FROM calls WHERE id = $1 AND state = 'open'",
      [callId]
    );
    const [found] = rows;
    if (!found) {
      return;
    }
    const conversationId = found.conversation_id;
    let over = false;
    await this.chat.changeChannel(conversationId, async (c) => {
      await shareAdministration(c);
      const at = await place(c, personId, conversationId, "FOR NO KEY UPDATE");
      const call = await callIn(c, conversationId);
      const { conversation } = at;
      if (!conversation || call?.id !== callId || call.state !== "open") {
        return [];
      }
      const events = await fn(c, { at, call, conversation });
      const after = await callIn(c, conversationId);
      over = after?.state === "ending";
      return events;
    });
    if (over) {
      void this.close(callId);
    }
  }

  // Someone is out of the call: it goes on without them, or ends as `ending`
  // says.
  private async without(
    c: PoolClient,
    here: Here,
    ending: (rest: CallPerson[]) => Ending
  ): Promise<ChatDelivery[]> {
    const { call, events } = await changed(c, here);
    if (lasts(here.conversation.pair === true, call.people)) {
      return events;
    }
    const { missed, why } = ending(call.people);
    await markEnding(c, call.id);
    const { conversationId, id: callId } = call;
    const over = tell(here, {
      callId,
      conversationId,
      type: "call_ended",
      why,
    });
    return [...over, ...(await this.missedLine(c, here, missed))];
  }

  // The line that says someone called, and news of it for whoever didn't answer.
  private async missedLine(
    c: PoolClient,
    here: Here,
    missed: CallPerson[]
  ): Promise<ChatDelivery[]> {
    const { at, call, conversation } = here;
    const all = readers(at, conversation);
    const ids = new Set(missed.map((p) => p.id));
    const whom = all.filter((p) => ids.has(p.id));
    if (whom.length === 0) {
      return [];
    }
    const { rows } = await c.query<{ name: string }>(
      "SELECT name FROM people WHERE id = $1",
      [call.startedBy]
    );
    const text = L("core.calls.missed", { name: rows[0]?.name ?? "" });
    const message = await systemLine(c, conversation.id, text, this.now());
    const unread = whom.filter(
      (p) => !this.chat.watches(p.id, conversation.id)
    );
    await c.query(
      "INSERT INTO unread (person_id, message_id) SELECT unnest($1::text[]), $2",
      [unread.map((p) => p.id), message.id]
    );
    return [
      ...tell(here, { message, type: "message" }),
      ...(await conversationEvents(c, conversation, all, unread)),
    ];
  }

  private async giveUp(id: string): Promise<void> {
    await this.attempt(async () => {
      await markEnding(this.pool, id);
      void this.close(id);
    });
  }

  // One attempt at a time for each room. Once it is gone, so is the call.
  private async close(id: string): Promise<void> {
    const attempt = this.closing.get(id) ?? this.closeRoom(id);
    this.closing.set(id, attempt);
    await attempt;
    this.closing.delete(id);
  }

  private async closeRoom(id: string): Promise<void> {
    await this.attempt(async () => {
      await this.rooms.close(id);
      await this.pool.query(
        "DELETE FROM calls WHERE id = $1 AND state = 'ending'",
        [id]
      );
    });
  }
}
