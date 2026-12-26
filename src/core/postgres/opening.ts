// What a person's chat opens with on PostgreSQL: who they are, the people, and the conversations and
// messages they may read, with the rules the SQLite core applies (People.canSeeConversation and
// People.visibleAt in src/core/people.ts). A closed channel is its people's alone, whatever their role; a DM
// is its person's; what a channel held before the history limit stays the owner's, with one line in its
// place for everyone else. Each conversation carries the person's unread count, and messages written in the
// same millisecond keep the order they were written in, as on SQLite.
//
// The messages are each conversation's first page, as Db.openingMessages in src/core/db.ts picks it: the
// newest OPENING_PAGE outside threads with the whole millisecond of the oldest of them, and the threads of the
// newest replies wherever they started, each with all its replies. Of the routines' requests from before that page,
// where SQLite brings every one, only the last of each routine the person sees comes, with its reply: the others come with the
// conversation's older pages, or with the page that draws them (routine-history.ts). `since` says, per conversation
// with older messages outside threads, from when its opening is whole. The conversations the person may read are
// picked first; only theirs are paged, in a fixed number of queries however many conversations there are, and the
// history limit is read once.
//
// Everything is read in one read-only REPEATABLE READ transaction, so the whole opening sees the database as
// it was at its first query: who the person is now (their role and access come from there, never from the
// caller), the conversations they are in and those conversations' messages. Someone taken out of a closed
// channel while an opening runs gets that channel as it was before, and the next opening leaves it out.
// The agents are those the person sees (src/core/postgres/agents.ts), as the Tucano's screens read them, with
// their instructions only for whoever may manage agents.
// A channel set aside by its last person (channel-keeping.ts) stays in that person's opening, marked `archived`, as
// on SQLite: the app lists it apart, to bring back. Not here yet: the routines themselves, and what a message carries beyond its author, text, time and thread
// (a reply's steps, a routine's schedule). docs/postgres-opening.md compares it with SQLite.
import type { Pool, PoolClient } from 'pg'
import { and, eq, sql } from 'drizzle-orm'
import { drizzleOn } from './drizzle'
import { agentQuestions, agentReplies, toolApprovals } from './schema'
import { L } from '../../shared/lang'
import { restricted, seesAgent, seesChannel } from '../../shared/access'
import { visibleAgents } from './agent-rows'
import type { AgentServiceState, BoardReplyProgress } from '../../shared/agents'
import type { Call } from '../../shared/calls'
import type { Agent, ChannelPerson, Conversation, Memory, Message, Person, PersonAccess, Role } from '../../shared/types'
import { dmOwner, peopleFor } from '../people-rules'
import { permissionsIn } from './administration'
import { openCalls } from './call-store'
import { formerNames } from './former-names'
import { memoriesOf } from './memories'
import { withAttachments } from './attachment-store'
import { quietRun } from './routine-quiet'
import { withReactions } from './reaction-store'
import { transaction } from './transaction'
import { Refusal } from './refusal'

// The messages outside threads a conversation's opening brings, as the SQLite core's snapshot pages them
// (PAGE in src/core/index.ts).
export const OPENING_PAGE = 100

export interface Opening {
  summaryFloor?: number
  you: string
  people: Person[]
  former: Pick<Person, 'id' | 'name'>[] // who no longer has access and appears in what this person reads (former-names.ts)
  conversations: Conversation[]
  messages: Message[]
  // Per conversation with older messages outside threads to page back to: from when its opening is whole.
  since?: Record<string, number>
  // The agents this person sees.
  agents: Agent[]
  memories?: Memory[]
  // Read in the same snapshot that decides whether the instructions above are visible.
  managesAgents: boolean
  pendingDms: string[]
  boardReplies: BoardReplyProgress[]
  // The calls in progress in the conversations above.
  calls?: Call[]
  // Whether agents can answer on this server, when the chat has agents (src/core/postgres/agent-replies.ts).
  agentService?: AgentServiceState
}

export interface ConversationRow {
  id: string
  kind: 'channel' | 'dm'
  name: string
  closed: boolean
  label: string | null
  topic: string | null
  summary?: string | null
  summary_at?: string | null
  threads: boolean
  pair: boolean
  owner: string | null
  created_by: string | null
  created_at: string
  // 0016: set aside by its last person, when it last changed keepers, and its fixed agents.
  archived: boolean
  kept_at: string | null
  agent_ids: string[]
  // 0079, 0090: who answers what mentions no one (channel-routing.ts).
  answers: Conversation['answers'] | null
  lead_agent_id: string | null
  people: ChannelPerson[]
}

// The surrounding query already requires access to the conversation. A summary can reveal
// earlier replies, so its reader must also have been here for the root. The arguments are
// SQL bind positions or a column of the recipient list, never identifiers supplied by a page.
export function threadSummaryColumn(reader: '$3' | '$6' | 'viewer.id', floor: '$4' | '$5'): string {
  return `CASE WHEN m.thread_summary_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM conversations place
    LEFT JOIN conversation_people member ON member.conversation_id = place.id AND member.person_id = ${reader}
    WHERE place.id = m.conversation_id AND (
      (place.kind = 'dm' AND place.owner = ${reader}) OR
      (place.kind = 'channel' AND NOT place.pair AND m.at >= ${floor} AND (NOT place.closed OR member.kept_access OR
        (m.at >= member.joined_at AND CASE WHEN member.joined_after_seq IS NULL THEN m.at > member.joined_at ELSE m.seq > member.joined_after_seq END)))
    )
  ) THEN jsonb_strip_nulls(jsonb_build_object('text', m.thread_summary, 'at', m.thread_summary_at,
    'until', m.thread_summary_until, 'coveredIds', CASE WHEN m.thread_summary_through IS NOT NULL THEN ARRAY(
      SELECT tied.id FROM messages tied JOIN messages boundary ON boundary.id = m.thread_summary_through
      WHERE tied.conversation_id = m.conversation_id AND tied.at = m.thread_summary_until
        AND (tied.id = m.id OR tied.thread_id = m.id) AND tied.seq BETWEEN m.seq AND boundary.seq
      ORDER BY tied.seq
    ) END)) END AS thread_summary`
}

// Whether the run behind a routine's request found nothing new and said nothing.
const noNews = (request: string): string => `EXISTS (SELECT 1 FROM agent_replies n WHERE n.request_id = ${request} AND ${quietRun('n')})`

// What an agent's message is when it is no answer: the note its failed reply left, or a question it asked. Whether a
// message was said in a call. And what a routine's request came to when its run found nothing new and said nothing. The
// reply, the question and the call's line know it; the message doesn't keep it.
export const KIND_COLUMNS = `(m.author_kind = 'agent' AND EXISTS (SELECT 1 FROM agent_replies f WHERE f.answer_id = m.id AND f.status = 'failed')) AS failed,
  (m.author_kind = 'agent' AND EXISTS (SELECT 1 FROM agent_questions q WHERE q.message_id = m.id)) AS asked,
  EXISTS (SELECT 1 FROM spoken_lines s WHERE s.message_id = m.id) AS spoken,
  (m.author_kind = 'routine' AND ${noNews('m.id')}) AS no_news`

export interface MessageRow {
  thread_summary?: Message['threadSummary'] | null
  id: string
  conversation_id: string
  routine_run?: Message['routine'] | null
  author_kind: Message['author']['kind']
  author_id: string | null
  text: string
  at: string
  thread_id: string | null
  edited_at?: string | null
  deleted_at?: string | null
  picked?: Message['picked'] | null
  picked_why?: string | null
  web_pages?: string[] | null
  web_searches?: string[] | null
  failed?: boolean | null
  asked?: boolean | null
  spoken?: boolean | null
  no_news?: boolean | null
}

// PostgreSQL compiles a statement it expects to be expensive (JIT), and on a large installation it compiled the
// page of messages on every opening, for longer than the statement then ran (docs/postgres-opening.md has the
// measurement). SET LOCAL lasts as long as the transaction, so the connection goes back to the pool as it was.
// It travels with BEGIN in one round trip, and unlike a connection option it also passes through a connection
// pooler.
export const SNAPSHOT = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL jit = off'

// The opening of the person with this id. Someone removed, or never here, gets an error and nothing else.
export function openingFor(pool: Pool, who: Pick<Person, 'id'>, page = OPENING_PAGE): Promise<Opening> {
  return transaction(pool, (c) => read(c, who.id, page), SNAPSHOT)
}

// The roster in an opening and in a people event. Only pair labels need the names of those without access.
// Keep pictures off the hot path: sending a message reads access, never the team's image data.
export async function readProfiles(db: Pool | PoolClient, includeFormerNames = false) {
  const { rows } = await db.query<{ id: string; name: string; role: Role; about: string; picture: string | null; access: PersonAccess | null; chosen: PersonAccess | null; open_channels: string[]; active: boolean }>(
    `WITH p AS MATERIALIZED (
       SELECT id, name, role, about, effective_access(id, access) AS access, access AS chosen, created_at,
              CASE WHEN active THEN picture END AS picture, active
         FROM people WHERE active OR $1)
     SELECT id, name, role, about, access, chosen, picture, active,
            ARRAY(SELECT grant_id FROM jsonb_array_elements_text(
                    CASE WHEN jsonb_typeof(p.access->'channels') = 'array' THEN p.access->'channels' ELSE '[]'::jsonb END
                  ) grant_id
                  JOIN conversations ch ON ch.id = grant_id
                  WHERE ch.kind = 'channel' AND NOT ch.closed AND NOT ch.pair AND NOT ch.archived) AS open_channels
       FROM p ORDER BY created_at, name`,
    [includeFormerNames]
  )
  const everyone = rows.filter((r) => r.active).map((r): Person => ({
    id: r.id, name: r.name, role: r.role, about: r.about,
    ...(r.picture ? { picture: r.picture } : {}),
    ...(r.access ? { access: r.access } : {})
  }))
  // A grant can outlive a channel becoming private. Keep the stored scope
  // for authorization, but never include a closed channel id in the editor.
  // The editor writes the selection made for a person, so others' entries hold that one, without what teams add.
  const stored = new Map(rows.map(r => [r.id, r]))
  // What they see now goes beside it, for the pages that say so, when it isn't that: with what teams add, and without
  // an agent in test they brought in before they stopped managing agents.
  const roster = everyone.map(({ access, ...p }): Person => {
    const { chosen, open_channels: open } = stored.get(p.id)!
    // With nothing chosen, all `access` can say is which agents in test they don't see, which no page is told.
    if (!chosen) return p
    const channels = Array.isArray(chosen.channels) ? open.filter(id => chosen.channels.includes(id)) : []
    const total = p.role === 'member' && chosen.mode === 'picked' ? access : undefined
    const agents = new Set(Array.isArray(chosen.agents) ? chosen.agents : [])
    const differs = !!total && Array.isArray(total.agents) && (open.length > channels.length || total.agents.length < agents.size || total.agents.some(id => !agents.has(id)))
    return { ...p, access: { ...chosen, channels }, ...(differs ? { sees: { ...total, channels: open } } : {}) }
  })
  // Their own entry tells the viewer's page what to show them, so there their teams count.
  const rosterFor = (viewer: Person): Person[] => peopleFor(viewer, roster.map(p =>
    p.id === viewer.id && viewer.access?.mode === 'picked' ? { ...p, access: { ...viewer.access, channels: stored.get(p.id)!.open_channels }, sees: undefined } : p))
  return { everyone, roster, rosterFor, names: new Map(rows.map((p) => [p.id, p.name])) }
}

async function read(db: PoolClient, personId: string, page: number): Promise<Opening> {
  const { everyone, rosterFor, names } = await readProfiles(db, true)
  const person = everyone.find((p) => p.id === personId)
  if (!person) throw new Refusal(L('core.people.thatPersonIsNoLongerHere'))
  const ownerId = everyone.find((p) => p.role === 'owner')?.id ?? ''
  const limit = await historyLimit(db)
  const { rows } = await db.query<ConversationRow>(
    `SELECT c.id, c.kind, c.name, c.closed, c.label, c.topic, c.threads, c.pair, c.owner, c.created_by, c.created_at,
            c.archived, c.kept_at, c.agent_ids, c.answers, c.lead_agent_id, c.summary, c.summary_at,
            coalesce(json_agg(json_build_object('id', cp.person_id, 'since', cp.joined_at) ORDER BY cp.joined_at, cp.person_id)
              FILTER (WHERE cp.person_id IS NOT NULL), '[]') AS people
       FROM conversations c LEFT JOIN conversation_people cp ON cp.conversation_id = c.id
      GROUP BY c.id ORDER BY c.created_at, c.id`
  )
  const active = new Set(everyone.map(p => p.id))
  const conversations = rows
    .map(toConversation)
    .filter((c) => sees(person, c, ownerId))
    .map((c) => forReader(activeMembers(c, active), person, names))
  const ids = conversations.map((c) => c.id)
  // Before the limit, a channel's messages are the owner's: anyone else reads from the limit on.
  const limited = person.role === 'owner' || !limit ? [] : conversations.filter((c) => c.kind === 'channel').map((c) => c.id)
  const pages = await firstPages(db, ids, page, limit)
  const picked = await pagedMessages(db, pages, page, limited, limit, person.id)
  const cut = [...new Set(picked.filter((m) => m.hidden).map((m) => m.conversation_id))]
  // Each with its reactions and the details of its pictures and files, never their bytes (attachment-store.ts).
  const messages = await withReactions(db, await withAttachments(db, picked.filter((m) => !m.hidden).map(toMessage)))
  const since: Record<string, number> = {}
  const shown = new Set(cut)
  for (const p of pages) {
    // Where a member's opening has the line in place of what came before the limit, older pages are offered
    // only while some of them are theirs to read: never from a time before the limit.
    if (p.edge !== null && (shown.has(p.id) ? p.older_shown : p.older)) since[p.id] = Number(p.edge)
  }
  const unread = await unreadCounts(db, ids, [person.id])
  const last = new Map(pages.map((p) => [p.id, p.last_at]))
  for (const c of conversations) {
    c.unread = unread.get(`${person.id} ${c.id}`) ?? 0
    const at = last.get(c.id)
    if (at !== null && at !== undefined) c.lastAt = Number(at)
  }
  const lines = cut.map((id): Message => ({ id: `heritage:${id}`, conversationId: id, author: { kind: 'system' }, text: L('core.people.earlierHistoryVisibleToThe'), at: limit }))
  const managesAgents = (await permissionsIn(db, person.id)).includes('manage_agents')
  const agents = await visibleAgents(db, person, managesAgents)
  // One indexed read for the whole sidebar, restricted to this person's visible DMs.
  const dms = conversations.filter((c) => c.kind === 'dm').map((c) => c.id)
  const pendingDms = dms.length ? (await db.query<{ conversation_id: string }>(
    `SELECT DISTINCT conversation_id FROM agent_replies WHERE requested_by = $1
       AND status IN ('pending', 'running') AND conversation_id = ANY($2::text[])`,
    [person.id, dms]
  )).rows.map((r) => r.conversation_id) : []
  // Use the same request set the page can read, including threads in channels.
  const requests = messages.filter((m) => m.author.kind === 'routine' || (m.author.kind === 'person' && m.author.id === person.id)).map((m) => m.id)
  const seen = new Set(agents.map((a) => a.id))
  const boardReplies = (await boardProgress(db, person.id, requests)).filter((r) => seen.has(r.agentId))
  const memories = await memoriesOf(db, person.id)
  const former = (await formerNames(db, [person], ownerId))(person)
  const calls = await openCalls(db, ids)
  return { ...(limit ? { summaryFloor: limit } : {}), ...(memories.length ? { memories } : {}), ...(calls.length ? { calls } : {}), boardReplies, you: person.id, people: rosterFor(person), former, conversations, messages: [...lines, ...messages], since, agents, managesAgents, pendingDms }
}

// One bounded read for the whole board, on the opening's connection. Pass the ids as
// one array parameter so even a large installation stays under the bind parameter limit.
export async function boardProgress(c: PoolClient, personId: string, requests: string[]): Promise<BoardReplyProgress[]> {
  if (!requests.length) return []
  const r = agentReplies
  const p = toolApprovals
  const q = agentQuestions
  return drizzleOn(c)
    .select({
      conversationId: r.conversationId, requestId: r.requestId, agentId: r.agentId,
      status: r.status, answerId: r.answerId, picked: r.picked, finishedAt: r.finishedAt, approvalUntil: p.expiresAt,
      threadId: r.threadId, questionUntil: q.expiresAt
    })
    .from(r)
    .leftJoin(p, and(eq(p.replyId, r.id), eq(p.requestedBy, personId), eq(p.status, 'pending')))
    .leftJoin(q, and(eq(q.replyId, r.id), eq(q.requestedBy, personId), eq(q.status, 'open')))
    .where(and(
      eq(r.requestedBy, personId),
      sql`${r.requestId} = ANY(${sql.param(requests)}::text[])`,
      sql`NOT EXISTS (SELECT 1 FROM agent_replies child WHERE child.parent_reply_id = ${r.id})`
    ))
}

export { activeAgents } from './agent-rows'

interface PageRow {
  id: string
  last_at: string | null
  edge: string | null // the time of the page's oldest message outside threads, when the page is full
  older: boolean // messages outside threads from before the edge
  older_shown: boolean // the same, from the history limit on
}

// For each conversation: when something was last said there, and where its first page of messages outside
// threads ends. Messages at the edge's millisecond all belong to the page.
async function firstPages(db: PoolClient, ids: string[], page: number, limit: number): Promise<PageRow[]> {
  const { rows } = await db.query<PageRow>(
    `SELECT c.id,
            (SELECT max(m.at) FROM messages m WHERE m.conversation_id = c.id) AS last_at,
            e.at AS edge,
            EXISTS (SELECT 1 FROM messages o WHERE o.conversation_id = c.id AND o.thread_id IS NULL AND o.at < e.at) AS older,
            EXISTS (SELECT 1 FROM messages o WHERE o.conversation_id = c.id AND o.thread_id IS NULL AND o.at < e.at AND o.at >= $3) AS older_shown
       FROM unnest($1::text[]) AS c(id)
       LEFT JOIN LATERAL (
         SELECT m.at FROM messages m WHERE m.conversation_id = c.id AND m.thread_id IS NULL
          ORDER BY m.at DESC, m.seq DESC OFFSET $2 LIMIT 1
       ) e ON true`,
    [ids, page - 1, limit]
  )
  return rows
}

interface PickedRow extends MessageRow {
  hidden: boolean
}

// The first pages' messages, in the order they were written. A message from before the limit in a channel in
// `limited` comes back as `hidden`, with its conversation only: not its id, author, text, time or thread.
async function pagedMessages(db: PoolClient, pages: PageRow[], page: number, limited: string[], limit: number, personId: string): Promise<PickedRow[]> {
  const { rows } = await db.query<PickedRow>(
    `WITH pages AS (SELECT * FROM unnest($1::text[], $2::bigint[]) AS p(id, edge)),
     -- Every root goes with the conversation it was picked in, and only a message of that conversation, or
     -- a reply there, comes along: a reply's thread id is never followed into another conversation.
     timeline AS (
       SELECT m.id, m.conversation_id FROM pages p
         JOIN messages m ON m.conversation_id = p.id AND m.thread_id IS NULL AND (p.edge IS NULL OR m.at >= p.edge)
     ),
     -- Use the thread id to break ties among the newest replies. SQLite orders by time alone.
     threads AS (
       SELECT r.thread_id AS id, p.id AS conversation_id FROM pages p CROSS JOIN LATERAL (
         SELECT m.thread_id FROM messages m WHERE m.conversation_id = p.id AND m.thread_id IS NOT NULL
          ORDER BY m.at DESC, m.thread_id LIMIT $3
       ) r
     ),
     -- The last request of each routine this person sees, however old. It is in the routine's conversation, from
     -- its last_at on, unless the routine moved there since: only for those is every request read.
     ran AS (
       SELECT id, agent_id, conversation_id, last_at FROM routines
        WHERE conversation_id = ANY($1) AND last_at IS NOT NULL AND (scope = 'channel' OR owner = $6)
     ),
     stayed AS (
       SELECT ran.id AS routine_id, ran.agent_id, a.id, a.conversation_id, a.at FROM ran CROSS JOIN LATERAL (
         SELECT m.id, m.conversation_id, m.at FROM messages m
          WHERE m.author_kind = 'routine' AND m.conversation_id = ran.conversation_id AND m.author_id = ran.id AND m.at >= ran.last_at
          ORDER BY m.at DESC, m.seq DESC LIMIT 1
       ) a
     ),
     moved AS (
       SELECT DISTINCT ON (ran.id) ran.agent_id, a.id, a.conversation_id, a.at FROM ran
         JOIN messages a ON a.author_kind = 'routine' AND a.author_id = ran.id AND a.conversation_id = ANY($1)
        WHERE NOT EXISTS (SELECT 1 FROM stayed WHERE stayed.routine_id = ran.id)
        ORDER BY ran.id, a.at DESC, a.seq DESC
     ),
     asks AS (
       SELECT id, conversation_id, at, agent_id FROM stayed UNION ALL SELECT id, conversation_id, at, agent_id FROM moved
     ),
     -- A run with nothing new left no answer to look for among all that was said since.
     answers AS (
       SELECT (SELECT r.id FROM messages r
                WHERE r.conversation_id = asks.conversation_id AND r.author_kind = 'agent' AND r.at > asks.at
                  AND (asks.agent_id IS NULL OR r.author_id = asks.agent_id)
                ORDER BY r.at, r.seq LIMIT 1) AS id,
              asks.conversation_id
         FROM asks WHERE NOT ${noNews('asks.id')}
     ),
     -- A busy channel can push pending work off the first page. Include the
     -- caller's own open requests and decisions, under the same visibility cut.
     waiting AS (
       SELECT id FROM agent_replies WHERE requested_by = $6 AND status IN ('pending', 'running')
       UNION SELECT reply_id FROM agent_questions WHERE requested_by = $6 AND status = 'open' AND expires_at > $7
       UNION SELECT reply_id FROM tool_approvals WHERE requested_by = $6 AND status = 'pending' AND expires_at > $7
     ),
     work AS (
       SELECT m.id, m.conversation_id FROM waiting w JOIN agent_replies r ON r.id = w.id
         JOIN messages m ON m.conversation_id = r.conversation_id AND m.id IN (r.request_id, r.answer_id)
        WHERE r.requested_by = $6 AND r.conversation_id = ANY($1)
     ),
     roots AS (
       SELECT id, conversation_id FROM timeline
       UNION SELECT id, conversation_id FROM threads
       UNION SELECT id, conversation_id FROM asks
       UNION SELECT id, conversation_id FROM answers WHERE id IS NOT NULL
     ),
     picked AS (
       SELECT m.id, m.conversation_id, m.author_kind, m.author_id, m.text, m.at, m.thread_id, m.seq, m.routine_run, m.edited_at, m.deleted_at, m.picked, m.picked_why, m.web_pages, m.web_searches, ${KIND_COLUMNS}, ${threadSummaryColumn('$6', '$5')} FROM messages m
        WHERE (m.id, m.conversation_id) IN (SELECT id, conversation_id FROM roots UNION SELECT id, conversation_id FROM work)
       UNION
       SELECT m.id, m.conversation_id, m.author_kind, m.author_id, m.text, m.at, m.thread_id, m.seq, m.routine_run, m.edited_at, m.deleted_at, m.picked, m.picked_why, m.web_pages, m.web_searches, ${KIND_COLUMNS}, ${threadSummaryColumn('$6', '$5')} FROM messages m
        WHERE (m.thread_id, m.conversation_id) IN (SELECT id, conversation_id FROM roots)
     ),
     marked AS (SELECT p.*, (p.conversation_id = ANY($4) AND p.at < $5) AS hidden FROM picked p)
     SELECT conversation_id, hidden,
            CASE WHEN hidden THEN '' ELSE id END AS id,
            CASE WHEN hidden THEN 'system' ELSE author_kind END AS author_kind,
            CASE WHEN hidden THEN NULL ELSE author_id END AS author_id,
            CASE WHEN hidden THEN '' ELSE text END AS text,
            CASE WHEN hidden THEN 0 ELSE at END AS at,
            CASE WHEN hidden THEN NULL ELSE thread_id END AS thread_id,
            CASE WHEN hidden THEN NULL ELSE routine_run END AS routine_run,
            CASE WHEN hidden THEN NULL ELSE thread_summary END AS thread_summary,
            CASE WHEN hidden THEN NULL ELSE edited_at END AS edited_at,
            CASE WHEN hidden THEN NULL ELSE deleted_at END AS deleted_at,
            CASE WHEN hidden THEN NULL ELSE picked END AS picked,
            CASE WHEN hidden THEN NULL ELSE picked_why END AS picked_why,
            CASE WHEN hidden THEN NULL ELSE web_pages END AS web_pages,
            CASE WHEN hidden THEN NULL ELSE web_searches END AS web_searches,
            (failed AND NOT hidden) AS failed,
            (asked AND NOT hidden) AS asked,
            (spoken AND NOT hidden) AS spoken,
            (no_news AND NOT hidden) AS no_news
       FROM marked ORDER BY marked.at, marked.seq`,
    [pages.map((p) => p.id), pages.map((p) => p.edge), page, limited, limit, personId, Date.now()]
  )
  return rows
}

// Stored membership still protects the channel's past. A pair keeps both people for its title.
export function activeMembers(conv: Conversation, active: ReadonlySet<string>): Conversation {
  if (!conv.people || conv.pair) return conv
  return { ...conv, people: conv.people.filter(p => active.has(p.id)) }
}

// Openings and events use the same projection. Keep hidden agents pinned in storage without giving out their ids.
export function forReader(c: Conversation, viewer: Person, names: Map<string, string>): Conversation {
  if (!c.pair) {
    if (c.kind === 'dm' || !c.members.length || !restricted(viewer)) return c
    // Its lead too: they read that the channel has one, not which.
    const { lead, ...rest } = c
    return { ...rest, members: c.members.filter((id) => seesAgent(viewer, [], id)), ...(lead !== undefined && seesAgent(viewer, [], lead) ? { lead } : {}) }
  }
  const other = c.people?.find((p) => p.id !== viewer.id)?.id
  const name = other ? names.get(other) : undefined
  return name ? { ...c, label: name, name } : c
}

// The history limit: when the installation's first invite was made (0 before any). Invites are never deleted
// on PostgreSQL (taking one back marks it), so the first one stays the first.
export async function historyLimit(db: Pool | PoolClient): Promise<number> {
  const { rows } = await db.query<{ at: string | null }>('SELECT min(created_at) AS at FROM invites')
  return Number(rows[0]?.at ?? 0)
}

// How many messages each of these people has not read in each of these conversations, in one query: keyed
// by `${personId} ${conversationId}`, with no entry where there are none.
export async function unreadCounts(db: Pool | PoolClient, conversationIds: string[], personIds: string[]): Promise<Map<string, number>> {
  const { rows } = await db.query<{ person_id: string; conversation_id: string; n: number }>(
    `SELECT u.person_id, m.conversation_id, count(*)::int AS n FROM unread u JOIN messages m ON m.id = u.message_id
      WHERE u.person_id = ANY($1) AND m.conversation_id = ANY($2) GROUP BY u.person_id, m.conversation_id`,
    [personIds, conversationIds]
  )
  return new Map(rows.map((r) => [`${r.person_id} ${r.conversation_id}`, r.n]))
}

// As People.canSeeConversation and withinAccess (src/core/access-policy.ts) decide it.
export function sees(person: Person, c: Conversation, ownerId: string): boolean {
  const dm = dmOwner(c, ownerId)
  if (dm !== undefined && dm !== person.id) return false
  if (c.kind !== 'dm' && c.people) return c.people.some((p) => p.id === person.id)
  // No sectors on PostgreSQL: a restricted person's DM is one with an agent they were given by name, and one with an
  // agent in test is only for whoever manages agents.
  return c.kind === 'dm' ? seesAgent(person, [], c.name) : seesChannel(person, c.id)
}

export function toConversation(r: ConversationRow): Conversation {
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    ...(r.label ? { label: r.label } : {}),
    ...(r.topic ? { topic: r.topic } : {}),
    ...(r.kind === 'dm' && r.summary != null ? { summary: r.summary, summaryAt: Number(r.summary_at) } : {}),
    ...(r.threads ? { threads: true } : {}),
    ...(r.answers ? { answers: r.answers } : {}),
    ...(typeof r.lead_agent_id === 'string' ? { lead: r.lead_agent_id } : {}),
    // A DM's one member is its agent, as on SQLite (its name holds the agent's id); a channel's are the agents fixed
    // there (setChannelMembers), and any other agent its people see is called there by @handle.
    members: r.kind === 'dm' ? [r.name] : [...(r.agent_ids ?? [])],
    ...(r.owner ? { owner: r.owner } : {}),
    ...(r.created_by ? { createdBy: r.created_by } : {}),
    ...(r.closed ? { people: r.people.map((p) => ({ id: p.id, since: Number(p.since) })) } : {}),
    ...(r.closed && r.pair ? { pair: true } : {}),
    ...(r.archived ? { archived: true } : {}),
    ...(r.kept_at !== null && r.kept_at !== undefined ? { keptAt: Number(r.kept_at) } : {}),
    createdAt: Number(r.created_at)
  }
}

export function toMessage(r: MessageRow): Message {
  const author: Message['author'] = r.author_kind === 'system' ? { kind: 'system' } : { kind: r.author_kind, id: r.author_id ?? '' }
  return { id: r.id, conversationId: r.conversation_id, author, text: r.text, at: Number(r.at), ...(r.thread_id ? { threadId: r.thread_id } : {}), ...(r.routine_run ? { routine: r.routine_run } : {}), ...(r.thread_summary ? { threadSummary: r.thread_summary } : {}), ...(typeof r.edited_at === 'string' ? { editedAt: Number(r.edited_at) } : {}), ...(typeof r.deleted_at === 'string' ? { deletedAt: Number(r.deleted_at) } : {}), ...(typeof r.picked === 'string' ? { picked: r.picked } : {}), ...(typeof r.picked_why === 'string' ? { pickedWhy: r.picked_why } : {}), ...(Array.isArray(r.web_pages) ? { webPages: r.web_pages } : {}), ...(Array.isArray(r.web_searches) ? { webSearches: r.web_searches } : {}), ...(r.failed === true ? { failed: true as const } : {}), ...(r.asked === true ? { asked: true as const } : {}), ...(r.spoken === true ? { spoken: true as const } : {}), ...(r.no_news === true ? { noNews: true as const } : {}) }
}
