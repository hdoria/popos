// Audio and video calls in a conversation (docs/postgres-calls.md): who may
// start one, enter, leave and decline, and what the others hear of it. Between
// two people the other one is called for a while; in a channel nobody is, and
// whoever reads it enters when they want. In an agent's DM, on a server where
// agents have a voice, the agent is brought into the room before the call is
// told of, and the call is over once the person leaves (docs/adr/0019).
//
// Each change happens in the conversation's turn and holds its row, so it waits
// for a removal of people in progress there. The room where the media goes is
// made and closed outside of it: a media server that is slow or down holds up
// no message. Until a room is confirmed gone its conversation opens no other
// call, and closing it is tried again, also after a restart.
//
// Who may stay is asked again after every change of access, every few seconds
// and at the start, always from the database: whoever may not is out of the
// call at that commit, and then of its room. If the room can't confirm that
// they left, the call ends for everyone.
import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import type { AgentRecord } from "../../shared/agents";
import { CALLS, lasts } from "../../shared/calls";
import type {
  Call,
  CallEnd,
  CallPerson,
  EnteredCall,
} from "../../shared/calls";
import { L } from "../../shared/lang";
import type { Conversation } from "../../shared/types";
import { shareAdministration } from "./administration";
import { mayCall, mayStay } from "./call-access";
import { callIn, markEnding, seat, seatsIn, toCall } from "./call-store";
import type { Caller, Entered, StoredCall } from "./call-store";
import { systemLine } from "./channel-keeper";
import { conversationEvents, place, reach, readers } from "./chat";
import type { ChatDelivery, PostgresChat } from "./chat";
import { sees } from "./opening";
import { Refusal } from "./refusal";
import { transaction } from "./transaction";

const AWAY_MS = 20_000;

// Where the media of a call goes. Each call here has a time limit of its own.
export interface CallRooms {
  // The agent comes in when the voice service gets to it: this only asks. Never
  // asked where agents have no voice.
  bring?: (callId: string, agent: AgentRecord) => Promise<void>;
  // Cuts everyone's line at once. Resolves only once the room is gone, or if it
  // never was.
  close: (callId: string) => Promise<void>;
  // Who has a line open to the room through this server.
  connected: (callId: string) => string[];
  open: (callId: string) => Promise<void>;
  // Who the room has now. Undefined: there is no room.
  people: (callId: string) => Promise<string[] | undefined>;
  // Cuts their line at once. Resolves only once the room doesn't have them.
  putOut: (callId: string, personId: string) => Promise<void>;
}

interface Options {
  // How long someone may be without a line before they count as gone: a page
  // that closed, or a network that is slow to come back.
  awayMs?: number;
  // A call is over, at its commit.
  ended?: (callId: string) => void;
  // A room that could not be made, asked or closed.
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
  | { call: Call; in: Entered; kind: "entered" }
  | { id: string; kind: "being-made" }
  | { agent: AgentRecord | undefined; kind: "ours" };

const ringing = (person: CallPerson): boolean => "ringsUntil" in person;

// Whoever was being called when the last person inside went.
const unansweredBy = (rest: CallPerson[]): Ending => {
  const missed = rest.filter(ringing);
  return { missed, why: missed.length > 0 ? "missed" : "over" };
};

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

// Who starts a call, confirmed, and the conversation, held until the change
// commits.
async function starting(
  c: PoolClient,
  who: Caller,
  conversationId: string,
  agents: boolean
): Promise<{
  agent: AgentRecord | undefined;
  at: Place;
  conversation: Conversation;
}> {
  await shareAdministration(c);
  const at = await place(c, who.personId, conversationId, "FOR NO KEY UPDATE");
  const [person, conversation] = reach(at);
  const agent = await mayCall(c, person, conversation, agents);
  if (conversation.pair === true && readers(at, conversation).length < 2) {
    throw new Refusal(L("core.calls.nobody"));
  }
  return { agent, at, conversation };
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
  private reviewing: Promise<void> | undefined;
  private tidying: Promise<void> | undefined;
  // Someone's access changed since the last review began.
  private stale = false;
  // Since when each entry in a call has had no line to it. Being let in again
  // takes it out, in the conversation's turn.
  private readonly away = new Map<string, number>();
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
    this.timer = setInterval(() => {
      void this.sweep();
    }, this.options.sweepMs ?? 5000);
    this.timer.unref();
    await this.sweep();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.sweeping;
    await this.reviewing;
    await this.tidying;
    await Promise.allSettled(this.making.values());
    await Promise.all(this.closing.values());
  }

  // Starts a call in this conversation, or enters the one there is.
  async startCall(who: Caller, conversationId: string): Promise<EnteredCall> {
    const id = randomUUID();
    const making = this.make(id, who, conversationId);
    this.making.set(id, making);
    try {
      return await making;
    } finally {
      this.making.delete(id);
    }
  }

  async joinCall(who: Caller, callId: string): Promise<EnteredCall> {
    let entered: EnteredCall | undefined;
    let again = false;
    await this.change(callId, who.personId, async (c, here) => {
      const { person } = here.at;
      if (!person || !sees(person, here.conversation, here.at.ownerId)) {
        return [];
      }
      await mayCall(c, person, here.conversation, this.agents);
      const seated = await seat(c, callId, who, this.now());
      const { call, events } = await changed(c, here);
      ({ again } = seated);
      entered = { ...call, entry: seated.entry };
      return events;
    });
    if (again) {
      void this.putOut(callId, who.personId);
    }
    return entered ?? gone();
  }

  // The name of this person, if they may be in this call now with this device and
  // this is the last time they came in. Asked on every connection to its room.
  async admit(
    who: Caller,
    at: { callId: string; entry: string }
  ): Promise<string | undefined> {
    return await this.nameIn(who, at, () => {
      // Whoever would take them out for being away waits for this to commit.
      this.away.delete(at.entry);
    });
  }

  // The same question from a page that isn't coming in: it stays as away as it
  // was.
  async mayEnter(
    who: Caller,
    at: { callId: string; entry: string }
  ): Promise<boolean> {
    const name = await this.nameIn(who, at);
    return name !== undefined;
  }

  // Someone's access changed, or a conversation is gone, already committed: who
  // may stay is asked at once.
  accessChanged(): void {
    void this.review();
    void this.closeEnding();
  }

  // Only from the page that is in it: one they came in from later stays.
  async leaveCall(
    personId: string,
    { callId, entry }: { callId: string; entry: string },
    unless: () => boolean = () => false
  ): Promise<void> {
    let out = false;
    await this.change(callId, personId, async (c, here) => {
      if (unless()) {
        return [];
      }
      const { rowCount } = await c.query(
        "DELETE FROM call_people WHERE call_id = $1 AND person_id = $2 AND entry = $3",
        [callId, personId, entry]
      );
      out = rowCount !== 0;
      return out ? await this.without(c, here, unansweredBy) : [];
    });
    if (out) {
      void this.putOut(callId, personId);
    }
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

  // Ends the calls nobody answered and takes out whoever may not stay or is
  // gone. The rooms are looked at after it, on their own: one that is slow holds
  // up none of this. What fails waits for the next time.
  async sweep(): Promise<void> {
    this.sweeping ??= this.look().finally(() => {
      this.sweeping = undefined;
    });
    await this.sweeping;
  }

  private async nameIn(
    who: Caller,
    { callId, entry }: { callId: string; entry: string },
    coming?: () => void
  ): Promise<string | undefined> {
    return await transaction(this.pool, async (c) => {
      await shareAdministration(c);
      const { rows } = await c.query<{ conversation_id: string }>(
        "SELECT conversation_id FROM calls WHERE id = $1 AND state = 'open'",
        [callId]
      );
      const conversationId = rows[0]?.conversation_id ?? "";
      const at = await place(c, who.personId, conversationId, "FOR SHARE");
      const seats = await seatsIn(c, callId);
      const theirs = seats.get(who.personId);
      const may =
        theirs?.entry === entry &&
        theirs.device === (who.device ?? null) &&
        at.conversation
          ? await mayStay(c, at, at.conversation, seats, this.agents)
          : undefined;
      const name =
        may?.has(who.personId) === true ? at.person?.name : undefined;
      if (name !== undefined) {
        coming?.();
      }
      return name;
    });
  }

  // Whether agents have a voice on this server.
  private get agents(): boolean {
    return this.rooms.bring !== undefined;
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
    await this.review();
    await this.dropAway();
    this.tidying ??= this.tidy().finally(() => {
      this.tidying = undefined;
    });
  }

  // Gives up the calls a stopped server was making, tries again to close the
  // rooms that are still there, and compares the others with their calls.
  private async tidy(): Promise<void> {
    await Promise.all([this.closeEnding(), this.compareRooms()]);
  }

  // One at a time, and once more if access changed while it was under way.
  private async review(): Promise<void> {
    this.stale = true;
    this.reviewing ??= this.reviewAll();
    await this.reviewing;
  }

  private async reviewAll(): Promise<void> {
    while (this.stale) {
      this.stale = false;
      // oxlint-disable-next-line no-await-in-loop -- each one starts after the change that asked for it
      await this.eachOpen(async (id) => {
        await this.reviewCall(id);
      });
    }
    this.reviewing = undefined;
  }

  // Whoever may not stay is out at the commit, whether inside or being called.
  private async reviewCall(callId: string): Promise<void> {
    let out: string[] = [];
    await this.change(callId, "", async (c, here) => {
      const seats = await seatsIn(c, callId);
      const may = await mayStay(
        c,
        here.at,
        here.conversation,
        seats,
        this.agents
      );
      out = here.call.people.map((p) => p.id).filter((id) => !may.has(id));
      if (out.length === 0) {
        return [];
      }
      await c.query(
        "DELETE FROM call_people WHERE call_id = $1 AND person_id = ANY($2)",
        [callId, out]
      );
      return await this.without(c, here, unansweredBy);
    });
    for (const personId of out) {
      void this.expel(callId, personId);
    }
  }

  private async openIds(): Promise<string[]> {
    const { rows } = await this.pool.query<{ id: string }>(
      "SELECT id FROM calls WHERE state = 'open'"
    );
    return rows.map((row) => row.id);
  }

  // What each room has, against who is in its call. It is also how someone who
  // was leaving, or being taken out, when a server stopped is found.
  private async compareRooms(): Promise<void> {
    await this.eachOpen(async (id) => {
      await this.compareRoom(id);
    });
  }

  private async eachOpen(fn: (id: string) => Promise<void>): Promise<void> {
    await this.attempt(async () => {
      const ids = await this.openIds();
      await Promise.all(
        ids.map(async (id) => {
          await this.attempt(async () => {
            await fn(id);
          });
        })
      );
    });
  }

  private async compareRoom(callId: string): Promise<void> {
    const there = await this.rooms.people(callId);
    if (there === undefined) {
      await this.endCall(callId);
      return;
    }
    const seats = await seatsIn(this.pool, callId);
    for (const personId of there.filter((id) => !seats.has(id))) {
      void this.expel(callId, personId);
    }
  }

  // Someone without a line for a while left without saying so.
  private async dropAway(): Promise<void> {
    const absent = new Set<string>();
    await this.eachOpen(async (id) => {
      await this.dropAwayFrom(id, absent);
    });
    for (const entry of this.away.keys()) {
      if (!absent.has(entry)) {
        this.away.delete(entry);
      }
    }
  }

  private async dropAwayFrom(
    callId: string,
    absent: Set<string>
  ): Promise<void> {
    const seats = await seatsIn(this.pool, callId);
    const now = this.now();
    const lines = new Set(this.rooms.connected(callId));
    const late = [...seats].filter(([personId, { entry }]) => {
      if (lines.has(personId)) {
        return false;
      }
      absent.add(entry);
      const since = this.away.get(entry) ?? now;
      this.away.set(entry, since);
      return now - since >= (this.options.awayMs ?? AWAY_MS);
    });
    await Promise.all(
      late.map(async ([personId, { entry }]) => {
        // They may have been let in again by the time it is their turn.
        await this.leaveCall(
          personId,
          { callId, entry },
          () => !this.away.has(entry)
        );
      })
    );
  }

  private async closeEnding(): Promise<void> {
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

  // They left, or came in again from somewhere else.
  private async putOut(callId: string, personId: string): Promise<void> {
    await this.attempt(async () => {
      await this.rooms.putOut(callId, personId);
    });
  }

  // They may not be there any more. If that isn't confirmed, nobody stays.
  private async expel(callId: string, personId: string): Promise<void> {
    try {
      await this.rooms.putOut(callId, personId);
    } catch (error) {
      this.options.failed?.(error);
      await this.attempt(async () => {
        await this.endCall(callId);
      });
    }
  }

  private async endCall(callId: string): Promise<void> {
    await this.change(callId, "", async (c, here) => {
      await c.query("DELETE FROM call_people WHERE call_id = $1", [callId]);
      return await this.without(c, here, () => ({ missed: [], why: "over" }));
    });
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
  ): Promise<EnteredCall> {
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
      if (found.in.again) {
        void this.putOut(found.call.id, who.personId);
      }
      return { ...found.call, entry: found.in.entry };
    }
    try {
      await this.rooms.open(id);
      if (found.agent) {
        await this.rooms.bring?.(id, found.agent);
      }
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
    let found: Found = { agent: undefined, kind: "ours" };
    await this.chat.changeChannel(conversationId, async (c) => {
      const { agent, at, conversation } = await starting(
        c,
        who,
        conversationId,
        this.agents
      );
      const call = await callIn(c, conversationId);
      if (call?.state === "ending") {
        throw new Refusal(L("core.calls.ending"));
      }
      if (call?.state === "opening") {
        found = { id: call.id, kind: "being-made" };
        return [];
      }
      if (call) {
        const entered = await seat(c, call.id, who, this.now());
        const now = await changed(c, { at, call, conversation });
        found = { call: now.call, in: entered, kind: "entered" };
        return now.events;
      }
      await c.query(
        "INSERT INTO calls (id, conversation_id, state, started_by, started_at) VALUES ($1, $2, 'opening', $3, $4)",
        [id, conversationId, who.personId, this.now()]
      );
      found = { agent, kind: "ours" };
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
  ): Promise<EnteredCall> {
    let started: EnteredCall | undefined;
    await this.chat.changeChannel(conversationId, async (c) => {
      const { at, conversation } = await starting(
        c,
        who,
        conversationId,
        this.agents
      );
      const call = await callIn(c, conversationId);
      if (call?.id !== id || call.state !== "opening") {
        return [];
      }
      const now = this.now();
      await c.query(
        "UPDATE calls SET state = 'open', started_at = $2 WHERE id = $1",
        [id, now]
      );
      const { entry } = await seat(c, id, who, now);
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
      started = { ...told.call, entry };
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
      this.options.ended?.(callId);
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
