// The agents of an installation on PostgreSQL (docs/postgres-agents.md): who they are, who may make and change them,
// and the DM each person has with each. Their replies are src/core/postgres/agent-replies.ts.
//
// Every method takes the id of whoever acts, as the server's sign-in found it, and reads that person again from the
// database: their role and permissions as they are now, never as the page says. Making and changing an agent takes
// `manage_agents`; its instructions are read only by whoever holds it. Opening a DM takes calling agents and writing
// to them in a DM (INVOKE_NEEDS), and an agent the person sees. A DM is its person's alone: no role opens another's.
//
// Events go out once their change committed, each to its one person, through the chat's queue (PostgresChat.announce):
// an agent to everyone who sees it, its instructions only to those who manage agents; a DM to its person only.
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { seesAgent } from '../../shared/access'
import { AGENT_LIMITS, type AgentRecord, type AgentWiki, HANDLE, handleFrom, isAgentWiki, missingFor, refuseAgent, toAgent } from '../../shared/agents'
import type { Agent, Conversation, Person, PersonAccess, Role } from '../../shared/types'
import { cleanName } from '../people-rules'
import { lockAdministration, permissionsIn, permissionsOfEveryone, shareAdministration } from './administration'
import { type ChatDelivery, conversationAt, conversationEvents, type PostgresChat } from './chat'
import { AGENT_COLUMNS, type AgentRow, activeAgents, toRecord } from './agent-rows'
import { matchesPerson, NAME_LOCK } from './person-names'
import { transaction } from './transaction'

// Someone here now, with what they see; undefined for someone removed or never here.
export async function presentPerson(c: Pool | PoolClient, id: unknown): Promise<Person | undefined> {
  if (typeof id !== 'string' || !id) return undefined
  const r = (await c.query<{ id: string; name: string; role: Role; about: string; access: PersonAccess | null }>('SELECT id, name, role, about, access FROM people WHERE id = $1 AND removed_at IS NULL', [id])).rows[0]
  return r && { id: r.id, name: r.name, role: r.role, about: r.about, ...(r.access ? { access: r.access } : {}) }
}

export async function ownerIdIn(c: Pool | PoolClient): Promise<string> {
  return (await c.query<{ id: string }>(`SELECT id FROM people WHERE role = 'owner' AND removed_at IS NULL`)).rows[0]?.id ?? ''
}

// An agent not set aside, by id.
export async function activeAgent(c: Pool | PoolClient, id: unknown): Promise<AgentRecord | undefined> {
  if (typeof id !== 'string' || !id) return undefined
  const r = (await c.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = $1 AND archived_at IS NULL`, [id])).rows[0]
  return r && toRecord(r)
}

function agentName(v: unknown): string {
  const name = typeof v === 'string' ? cleanName(v) : ''
  if (!name) refuseAgent('invalid')
  if (name.length > AGENT_LIMITS.name) refuseAgent('too-long')
  return name
}

function agentHandle(v: unknown, name: string): string {
  const handle = v === undefined ? handleFrom(name) : typeof v === 'string' ? v.trim().replace(/^@/, '').toLowerCase() : ''
  if (!HANDLE.test(handle)) refuseAgent('invalid')
  return handle
}

// Unset: what it was (none for a new agent). Anything but 'none' or 'read' is refused, never read as either.
function agentWiki(v: unknown, was: AgentWiki): AgentWiki {
  if (v === undefined) return was
  return isAgentWiki(v) ? v : refuseAgent('invalid')
}

function agentInstructions(v: unknown): string {
  if (typeof v !== 'string') refuseAgent('invalid')
  const text = (v as string).trim()
  if (text.length > AGENT_LIMITS.instructions) refuseAgent('too-long')
  return text
}

export class PostgresAgents {
  constructor(
    private readonly pool: Pool,
    private readonly chat: PostgresChat
  ) {}

  // The agents this person sees, oldest first, their instructions only for whoever may manage agents. Someone
  // removed or never here is refused.
  list(actorId: string): Promise<Agent[]> {
    return transaction(
      this.pool,
      async (c) => {
        const actor = (await presentPerson(c, actorId)) ?? refuseAgent('not-allowed')
        const manages = (await permissionsIn(c, actor.id)).includes('manage_agents')
        return (await activeAgents(c)).filter((a) => seesAgent(actor, [], a.id)).map((a) => toAgent(a, manages))
      },
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
    )
  }

  // A new agent, by whoever may manage agents. `handle`: what @ calls it by; unset, made from its name. `wiki`:
  // whether it reads the team wiki; unset, it doesn't.
  async create(actorId: string, p: { name: unknown; handle?: unknown; instructions?: unknown; wiki?: unknown }, now = Date.now()): Promise<Agent> {
    const name = agentName(p.name)
    const handle = agentHandle(p.handle, name)
    const instructions = agentInstructions(p.instructions ?? '')
    const wiki = agentWiki(p.wiki, 'none')
    const { record, out } = await transaction(this.pool, async (c) => {
      await shareAdministration(c)
      await this.manager(c, actorId)
      await c.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      if (await matchesPerson(c, name, handle)) refuseAgent('name-taken')
      if (Number((await c.query<{ n: string }>('SELECT count(*) AS n FROM agents WHERE archived_at IS NULL')).rows[0]!.n) >= AGENT_LIMITS.agents) refuseAgent('limit')
      const row = (
        await c.query<AgentRow>(
          `INSERT INTO agents (id, name, handle, instructions, wiki, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
           ON CONFLICT (handle) DO NOTHING RETURNING ${AGENT_COLUMNS}`,
          [randomUUID(), name, handle, instructions, wiki, actorId, now]
        )
      ).rows[0]
      if (!row) refuseAgent('name-taken')
      const record = toRecord(row!)
      await this.audit(c, actorId, 'agent.created', record.id, now, ['name', 'handle', 'instructions', ...(wiki !== 'none' ? ['wiki'] : [])])
      return { record, out: await this.agentEvents(c, record) }
    })
    this.chat.announce(out)
    return toAgent(record, true)
  }

  // An agent's new name, handle, instructions or wiki reading, by whoever may manage agents. Everyone who sees it
  // hears of it. A call that says `wiki` holds the administration lock alone: a reply being dispatched (which shares
  // it) ends before, and the next reads the new value. Who may manage agents is read under that same lock.
  async update(actorId: string, agentId: string, p: { name?: unknown; handle?: unknown; instructions?: unknown; wiki?: unknown }, now = Date.now()): Promise<Agent> {
    agentWiki(p.wiki, 'none') // refused before any lock
    const { record, out } = await transaction(this.pool, async (c) => {
      if (p.wiki === undefined) await shareAdministration(c)
      else await lockAdministration(c)
      await this.manager(c, actorId)
      await c.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      const old = toRecord((await c.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = $1 AND archived_at IS NULL FOR UPDATE`, [agentId])).rows[0] ?? refuseAgent('not-found'))
      const name = p.name === undefined ? old.name : agentName(p.name)
      const handle = p.handle === undefined ? old.handle : agentHandle(p.handle, name)
      const instructions = p.instructions === undefined ? old.instructions : agentInstructions(p.instructions)
      const wiki = agentWiki(p.wiki, old.wiki)
      if ((name !== old.name || handle !== old.handle) && (await matchesPerson(c, name, handle))) refuseAgent('name-taken')
      if (handle !== old.handle && (await c.query('SELECT 1 FROM agents WHERE handle = $1', [handle])).rowCount) refuseAgent('name-taken')
      const row = (
        await c.query<AgentRow>(`UPDATE agents SET name = $2, handle = $3, instructions = $4, wiki = $5, updated_at = $6 WHERE id = $1 RETURNING ${AGENT_COLUMNS}`, [agentId, name, handle, instructions, wiki, now])
      ).rows[0]!
      const fields = [name !== old.name && 'name', handle !== old.handle && 'handle', instructions !== old.instructions && 'instructions', wiki !== old.wiki && 'wiki'].filter((f): f is string => !!f)
      const record = toRecord(row)
      await this.audit(c, actorId, 'agent.updated', record.id, now, fields)
      return { record, out: await this.agentEvents(c, record) }
    })
    this.chat.announce(out)
    return toAgent(record, true)
  }

  // This person's DM with an agent they see, made the first time: one per person and agent, whoever asks twice or
  // at once. Only they read it, whatever anyone's role.
  async openDm(actorId: string, agentId: string, now = Date.now()): Promise<Conversation> {
    const { conversation, out, made } = await transaction(this.pool, async (c) => {
      await shareAdministration(c)
      const actor = (await presentPerson(c, actorId)) ?? refuseAgent('not-allowed')
      const { id, made } = await reserveDm(c, actor, agentId, randomUUID(), now)
      const conversation = (await conversationAt(c, id))!
      const [told] = await conversationEvents(c, conversation, [actor])
      return { conversation: (told!.event as { conversation: Conversation }).conversation, out: made ? [told!] : [], made }
    })
    if (made) this.chat.announce(out, conversation.id)
    return conversation
  }

  // Whoever acts, while they may manage agents.
  private async manager(c: PoolClient, actorId: string): Promise<void> {
    const actor = await presentPerson(c, actorId)
    if (!actor || !(await permissionsIn(c, actor.id)).includes('manage_agents')) refuseAgent('not-allowed')
  }

  // The agent for each person here who sees it, with its instructions only for those who manage agents.
  private async agentEvents(c: PoolClient, record: AgentRecord): Promise<ChatDelivery[]> {
    const everyone = await permissionsOfEveryone(c)
    const people = (await c.query<{ id: string; role: Role; access: PersonAccess | null }>('SELECT id, role, access FROM people WHERE removed_at IS NULL ORDER BY created_at, name')).rows
    return people
      .filter((p) => seesAgent({ role: p.role, ...(p.access ? { access: p.access } : {}) }, [], record.id))
      .map((p) => ({ to: p.id, event: { type: 'agent', agent: toAgent(record, everyone.get(p.id)?.includes('manage_agents') ?? false) } }))
  }

  // Who did what to which agent: ids and the fields changed, never names or instructions.
  private async audit(c: PoolClient, actor: string, kind: string, target: string, at: number, fields: string[]): Promise<void> {
    await c.query('INSERT INTO activity (id, at, person_id, kind, target, detail) VALUES ($1, $2, $3, $4, $5, $6)', [randomUUID(), at, actor, kind, target, JSON.stringify({ fields })])
  }
}

// Use the same DM for an explicit open and a task's first message. The caller holds shareAdministration
// and publishes any new conversation only once the surrounding transaction commits.
export async function reserveDm(c: PoolClient, actor: Person, agentId: string, target: string | Conversation, now: number, action: 'open' | 'post' = 'open') {
  if (missingFor('dm', await permissionsIn(c, actor.id)).some((p) => action === 'post' || p !== 'post')) refuseAgent('not-allowed')
  const agent = await activeAgent(c, agentId)
  if (!agent || !seesAgent(actor, [], agent.id)) refuseAgent('not-found')
  // The caller may already hold this DM's turn and row lock.
  if (typeof target !== 'string') {
    if (target.kind !== 'dm' || target.owner !== actor.id || target.name !== agentId) return refuseAgent('not-found')
    return { id: target.id, made: false }
  }
  const made = (
    await c.query<{ id: string }>(
      `INSERT INTO conversations (id, kind, name, owner, created_by, created_at) VALUES ($1, 'dm', $2, $3, $3, $4)
       ON CONFLICT (owner, name) WHERE kind = 'dm' DO NOTHING RETURNING id`,
      [target, agentId, actor.id, now]
    )
  ).rows[0]
  const id = made?.id ?? (await c.query<{ id: string }>(`SELECT id FROM conversations WHERE kind = 'dm' AND owner = $1 AND name = $2`, [actor.id, agentId])).rows[0]!.id
  return { id, made: !!made }
}
