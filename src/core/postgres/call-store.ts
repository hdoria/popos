// The rows of calls and of who is in them (0082_calls.sql), read and written in
// the caller's transaction. What to write is decided in calls.ts.
import type { Pool, PoolClient } from "pg";

import type { Call, CallPerson } from "../../shared/calls";

type Db = Pick<Pool | PoolClient, "query">;

// Who asks, and with which device, when the server knows it.
export interface Caller {
  device?: string;
  personId: string;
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

// Everyone out, and the conversation waits for its room to be gone.
export async function markEnding(db: Db, callId: string): Promise<void> {
  await db.query("DELETE FROM call_people WHERE call_id = $1", [callId]);
  await db.query("UPDATE calls SET state = 'ending' WHERE id = $1", [callId]);
}

// In with this device, which takes the place of any other of theirs.
export async function seat(
  db: Db,
  callId: string,
  who: Caller,
  at: number
): Promise<void> {
  await db.query(
    `INSERT INTO call_people (call_id, person_id, joined_at, device) VALUES ($1, $2, $3, $4)
     ON CONFLICT (call_id, person_id) DO UPDATE
       SET joined_at = coalesce(call_people.joined_at, excluded.joined_at), rings_until = NULL, device = excluded.device`,
    [callId, who.personId, at, who.device ?? null]
  );
}
