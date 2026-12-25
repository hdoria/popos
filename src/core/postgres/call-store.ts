// The rows of calls and of who is in them (0082_calls.sql), read and written in
// the caller's transaction. What to write is decided in calls.ts.
import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";

import type { Call, CallPerson } from "../../shared/calls";
import type { CoreEvent } from "../../shared/rpc";
import type { Person } from "../../shared/types";

type Db = Pick<Pool | PoolClient, "query">;

// Who asks, and with which device, when the server knows it.
export interface Caller {
  device?: string;
  personId: string;
}

export interface Seat {
  // Null when the server didn't know it.
  device: string | null;
  // The id of the last time they came in: a page with an older one is out.
  entry: string;
}

export interface Entered {
  // They were in it already, from a page that is now out.
  again: boolean;
  entry: string;
}

export interface StoredCall extends Call {
  state: "ending" | "open" | "opening";
}

interface PersonRow {
  id: string;
  joinedAt: number | null;
  ringsUntil: number;
}

interface CallRow {
  conversation_id: string;
  id: string;
  people: PersonRow[];
  started_at: string;
  started_by: string;
  state: StoredCall["state"];
}

const toPerson = ({ id, joinedAt, ringsUntil }: PersonRow): CallPerson =>
  joinedAt === null ? { id, ringsUntil } : { id, joinedAt };

async function callsIn(
  db: Db,
  conversationIds: string[]
): Promise<StoredCall[]> {
  const { rows } = await db.query<CallRow>(
    `SELECT k.id, k.conversation_id, k.state, k.started_by, k.started_at,
            coalesce(json_agg(json_build_object('id', p.person_id, 'joinedAt', p.joined_at, 'ringsUntil', p.rings_until)
              ORDER BY p.joined_at NULLS LAST, p.person_id) FILTER (WHERE p.person_id IS NOT NULL), '[]') AS people
       FROM calls k LEFT JOIN call_people p ON p.call_id = k.id
      WHERE k.conversation_id = ANY($1) GROUP BY k.id`,
    [conversationIds]
  );
  return rows.map((row) => ({
    conversationId: row.conversation_id,
    id: row.id,
    people: row.people.map(toPerson),
    startedAt: Number(row.started_at),
    startedBy: row.started_by,
    state: row.state,
  }));
}

export async function callIn(
  db: Db,
  conversationId: string
): Promise<StoredCall | undefined> {
  const [call] = await callsIn(db, [conversationId]);
  return call;
}

// What a page may know of a call: not that one is being made or closed.
export const toCall = ({ state: _state, ...call }: StoredCall): Call => call;

export async function openCalls(
  db: Db,
  conversationIds: string[]
): Promise<Call[]> {
  const all = await callsIn(db, conversationIds);
  return all.filter((call) => call.state === "open").map(toCall);
}

// The call going on in a conversation, for whoever only now came to read it. The
// others hear again what they know.
export async function callNews(
  db: Db,
  conversationId: string,
  people: Pick<Person, "id">[]
): Promise<{ event: CoreEvent; to: string }[]> {
  const calls = await openCalls(db, [conversationId]);
  return calls.flatMap((call) =>
    people.map(({ id }) => ({
      event: { call, conversationId, type: "call" },
      to: id,
    }))
  );
}

// Everyone out, and the conversation waits for its room to be gone.
export async function markEnding(db: Db, callId: string): Promise<void> {
  await db.query("DELETE FROM call_people WHERE call_id = $1", [callId]);
  await db.query("UPDATE calls SET state = 'ending' WHERE id = $1", [callId]);
}

// Every call is over: this server has nowhere for their media any more. Their
// rooms are closed if it has one again.
export async function endCalls(db: Db): Promise<void> {
  await db.query(
    `WITH gone AS (DELETE FROM call_people)
     UPDATE calls SET state = 'ending' WHERE state <> 'ending'`
  );
}

// In with this device, in the place of wherever else they were in it.
export async function seat(
  db: Db,
  callId: string,
  who: Caller,
  at: number
): Promise<Entered> {
  const { rowCount } = await db.query(
    "SELECT 1 FROM call_people WHERE call_id = $1 AND person_id = $2 AND joined_at IS NOT NULL",
    [callId, who.personId]
  );
  const entry = randomUUID();
  await db.query(
    `INSERT INTO call_people (call_id, person_id, joined_at, device, entry) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (call_id, person_id) DO UPDATE
       SET joined_at = coalesce(call_people.joined_at, excluded.joined_at), rings_until = NULL,
           device = excluded.device, entry = excluded.entry`,
    [callId, who.personId, at, who.device ?? null, entry]
  );
  return { again: rowCount !== 0, entry };
}

// Each person in it.
export async function seatsIn(
  db: Db,
  callId: string
): Promise<Map<string, Seat>> {
  const { rows } = await db.query<Seat & { person_id: string }>(
    "SELECT person_id, device, entry FROM call_people WHERE call_id = $1 AND joined_at IS NOT NULL",
    [callId]
  );
  return new Map(
    rows.map(({ device, entry, person_id: id }) => [id, { device, entry }])
  );
}
