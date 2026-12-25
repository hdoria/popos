// The provider can choose only a numbered result of its own search. The
// numbers live for one reply. Neither message IDs nor author IDs leave here.
import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import type { ReadCall, ReadTool } from '../../shared/agent-knowledge-tools'
import { AGENT_LIMITS } from '../../shared/agents'
import { rank } from '../memory-search'
import type { Asked } from './agent-access'
import type { KnowledgeRead } from './agent-knowledge'
import { historyLimit } from './opening'
import { NAME_LOCK } from './person-names'
import { searchWords } from './wiki-rules'

type Line = { id: string; kind: 'person' | 'agent'; text: string }
type Row = Line & { root: string; opening: string | null }
type Hit = { root: Line; replies: Line[]; order: number }
type Search = Extract<ReadCall, { name: 'search_threads' }>
type Open = Extract<ReadCall, { name: 'read_thread' }>

const allowed = (a: Asked) => !a.routine && (a.conversation.kind === 'dm' ||
  (!a.conversation.pair && a.conversation.members.includes(a.agent.id)))

// The reply is for everyone in this conversation. For each side of the
// thread, apply the most restrictive time and sequence boundaries of its
// current readers. A member who kept access when the channel closed adds
// no boundary. The surrounding transaction already holds the conversation.
async function candidates(c: PoolClient, a: Asked, probe: boolean) {
  const channel = a.conversation.kind === 'channel'
  if (channel && !probe) await c.query('SELECT pg_advisory_xact_lock_shared($1)', [NAME_LOCK])
  const floor = channel ? await historyLimit(c) : 0
  // Limit the set before grouping. Only the newest reply to a given
  // opening carries that opening's text back across the connection.
  const read = probe ? 'SELECT 1 FROM recent' : `
    SELECT id, kind, left(text, $6) AS text, root,
           CASE WHEN row_number() OVER (PARTITION BY root ORDER BY at DESC, seq DESC) = 1
                THEN left(opening, $6) END AS opening
    FROM recent ORDER BY at DESC, seq DESC`
  return c.query<Row>(
    `WITH boundary AS (
       SELECT max(cp.joined_at) AS since, max(cp.joined_after_seq) AS after_seq,
              max(cp.joined_at) FILTER (WHERE cp.joined_after_seq IS NULL) AS strictly_after
       FROM conversation_people cp JOIN people p ON p.id = cp.person_id
       WHERE $5::boolean AND cp.conversation_id = $1 AND NOT cp.kept_access AND p.removed_at IS NULL
     ), recent AS (
       SELECT ${probe ? '1' : 'm.at, m.seq, m.id, m.author_kind AS kind, m.text, r.id AS root, r.text AS opening'}
       FROM messages m JOIN messages r ON r.id = m.thread_id AND r.conversation_id = m.conversation_id
       CROSS JOIN boundary b
       WHERE m.conversation_id = $1 AND m.thread_id IS NOT NULL AND m.seq < $2
         AND r.id IS DISTINCT FROM $3 AND r.thread_id IS NULL AND r.seq < m.seq
         AND r.author_kind = 'person' AND r.text ~ '[^[:space:]]' AND m.text ~ '[^[:space:]]'
         AND least(r.at, m.at) >= $4 AND (b.since IS NULL OR least(r.at, m.at) >= b.since)
         AND (b.strictly_after IS NULL OR least(r.at, m.at) > b.strictly_after)
         AND (b.after_seq IS NULL OR r.seq > b.after_seq)
         AND (m.author_kind = 'person' OR (m.author_kind = 'agent' AND EXISTS (
           SELECT 1 FROM agent_replies ar
           WHERE ar.answer_id = m.id AND ar.conversation_id = $1 AND ar.agent_id = m.author_id
             AND ar.thread_id = r.id AND ar.status = 'done'
             AND NOT EXISTS (SELECT 1 FROM tool_approvals t WHERE t.reply_id = ar.id AND t.tool <> 'remember')
             AND NOT EXISTS (SELECT 1 FROM agent_questions q WHERE q.reply_id = ar.id)
         )))
       ${probe ? 'LIMIT 1' : 'ORDER BY m.at DESC, m.seq DESC LIMIT 400'}
     ) ${read}`,
    [a.conversation.id, a.seq, a.requestThreadId, floor, channel && !!a.conversation.people,
      ...(probe ? [] : [AGENT_LIMITS.input])])
}

export async function hasOtherThread(c: PoolClient, a: Asked): Promise<boolean> {
  return allowed(a) && !!(await candidates(c, a, true)).rowCount
}

// PostgreSQL counts code points. The provider budgets use JavaScript
// string lengths. Never send half of a surrogate pair at a boundary.
const clip = (text: string, n: number) => text.slice(0, n).replace(/\p{Surrogate}$/u, '')

function search(call: Search, rows: Row[]) {
  const groups = new Map<string, Hit>()
  for (const r of rows) {
    let hit = groups.get(r.root)
    if (!hit) {
      if (r.opening === null) throw new Error('Missing thread opening')
      hit = { root: { id: r.root, kind: 'person', text: clip(r.opening, AGENT_LIMITS.input) }, replies: [], order: groups.size }
      groups.set(r.root, hit)
    }
    hit.replies.push({ id: r.id, kind: r.kind, text: clip(r.text, AGENT_LIMITS.input) })
  }
  const hits = rank([...groups.values()], h => [h.root.text, ...h.replies.map(m => m.text)].join('\n'),
    searchWords(call.query).join(' '), 5, (a, b) => a.order - b.order)
  const threads = hits.map((h, i) => ({
    thread: String(i + 1), root: clip(h.root.text, 240), last: clip(h.replies[0]!.text, 240)
  }))
  const result: KnowledgeRead = {
    call, output: JSON.stringify({ threads }), lines: hits.flatMap(h => [h.root.id, h.replies[0]!.id])
  }
  return { hits, result }
}

function open(call: Open, hits: Hit[]): KnowledgeRead {
  const hit = hits[Number(call.thread) - 1]
  if (!hit) return { call, output: JSON.stringify({ available: false }) }
  const lines = [hit.root]
  let room = 8000 - hit.root.text.length
  for (const reply of hit.replies.slice(0, AGENT_LIMITS.contextMessages - 1)) {
    if (room <= 0) break
    const text = clip(reply.text, room)
    if (!text) break
    lines.splice(1, 0, { ...reply, text })
    room -= text.length
    if (text.length < reply.text.length) break
  }
  return {
    call, lines: lines.map(m => m.id),
    output: JSON.stringify({ messages: lines.map(({ kind, text }) => ({ kind, text })) })
  }
}

// Before each continuation and publication, reconstruct the results under
// today's access. A later message cannot displace a hit from before the request.
export async function threadKnowledge(c: PoolClient, a: Asked, reads: readonly KnowledgeRead[], next?: ReadCall) {
  const first = reads[0]?.call ?? next
  if (!allowed(a) || first?.name !== 'search_threads' || reads.length > 2) return
  const { rows } = await candidates(c, a, false)
  // Losing the last candidate cannot invalidate an already empty search.
  // A nonempty result still fails comparison if a previously sent hit goes away.
  if (!rows.length && !reads.length) return
  const { result, hits } = search(first, rows)
  const offered: ReadTool[] = hits.length ? ['read_thread'] : []
  if (!reads.length) return { offered, result }
  if (!isDeepStrictEqual(result, reads[0])) return
  if (reads[1]) {
    const call = reads[1].call
    if (next || call.name !== 'read_thread' || !isDeepStrictEqual(open(call, hits), reads[1])) return
  }
  if (!next) return { offered: [], result: undefined }
  if (next.name !== 'read_thread' || !hits.length) return
  return { offered: [], result: open(next, hits) }
}
