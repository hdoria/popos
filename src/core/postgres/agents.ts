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
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { seesAgent } from '../../shared/access'
import { AGENT_LIMITS, type AgentRecord, type AgentWiki, HANDLE, handleFrom, isAgentWiki, missingFor, refuseAgent, toAgent } from '../../shared/agents'
import type { Agent, Conversation, Person, PersonAccess, Role } from '../../shared/types'
import type { AiChoice } from '../../shared/ai-providers'
import { aiChoice, sameChoice } from '../../shared/ai-providers'
import { L } from '../../shared/lang'
import { isAdmin } from '../policy-people'
import type { AiServices } from './ai-services'
import { aiServices } from './ai-services'
import { Refusal } from './refusal'
import { retireAgent } from './agent-deletion'
import type { AskedIdentity, Identity } from './agent-identity'
import { identityChanges, identityOf } from './agent-identity'
import { cleanName } from '../people-rules'
import { lockAdministration, permissionsIn, permissionsOfEveryone, shareAdministration } from './administration'
import { freeLost } from './browser-holds'
import { type ChatDelivery, conversationAt, conversationEvents, place, type PostgresChat, readers } from './chat'
import type { AgentReplies } from './agent-replies'
import { AGENT_COLUMNS, type AgentRow, toRecord, visibleAgents } from './agent-rows'
import { drizzleOn, type Tx } from './drizzle'
import { beginFirstSetup } from './first-setup'
import { agentNameKey, matchesPerson, NAME_LOCK } from './person-names'
import { openSince } from './person-suspension'
import { agentQuestions, agentReplies, agents, conversations, routines, tasks, toolApprovals } from './schema'
import { transaction } from './transaction'
import { endUnfinished } from './unfinished-choice'
import { hasSearchKey } from './web-search-key'
import { WhatsAppStore } from './whatsapp-store'

// Someone here now, with what they see; undefined for someone removed, suspended or never here. `askedAt`: when they asked
// for something that takes a while (an answer of the AI service, a file being read), to check them again at its end.
export async function presentPerson(c: Pool | PoolClient, id: unknown, askedAt?: number): Promise<Person | undefined> {
  if (typeof id !== 'string' || !id) return undefined
  const r = (await c.query<{ id: string; name: string; role: Role; about: string; access: PersonAccess | null }>('SELECT id, name, role, about, effective_access(id, access) AS access FROM people WHERE id = $1 AND active AND ($2::bigint IS NULL OR ' + openSince('$2') + ')', [id, askedAt ?? null])).rows[0]
  return r && { id: r.id, name: r.name, role: r.role, about: r.about, ...(r.access ? { access: r.access } : {}) }
}

export async function ownerIdIn(c: Pool | PoolClient): Promise<string> {
  return (await c.query<{ id: string }>(`SELECT id FROM people WHERE role = 'owner' AND active`)).rows[0]?.id ?? ''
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

// Unset: what it was (the installation's default for a new agent). Null: the default. Otherwise a model on the list
// (src/shared/ai-providers.ts).
function agentAi(v: unknown, was: AiChoice | undefined): AiChoice | undefined {
  if (v === undefined) {
    return was
  }
  return v === null ? undefined : (aiChoice(v) ?? refuseAgent('invalid'))
}

const aiValues = (ai: AiChoice | undefined): (string | null)[] => [ai?.provider ?? null, ai?.model ?? null, ai?.account ?? null]

// Under NAME_LOCK. Archiving frees one place but keeps the identity of the author in history.
async function checkIdentity(c: PoolClient, name: string, handle: string, action: 'create' | 'restore' | 'edit', id?: string): Promise<void> {
  // The handle remains reserved while archived. A new person may share its first
  // name, just as while the agent is active. Restoration does not claim a new identity.
  if (action !== 'restore' && await matchesPerson(c, name, handle)) refuseAgent('name-taken')
  const rows = await drizzleOn(c).select({ id: agents.id, name: agents.name, handle: agents.handle, archived: agents.archivedAt }).from(agents).where(isNull(agents.deletedAt))
  const key = agentNameKey(name)
  const renaming = action === 'create' || (action === 'edit' && rows.find(r => r.id === id)?.name !== name)
  if (rows.some((r) => r.id !== id && (r.handle === handle || (renaming && agentNameKey(r.name) === key)))) refuseAgent('name-taken')
  if (action !== 'edit' && rows.filter((r) => r.archived === null).length >= AGENT_LIMITS.agents) refuseAgent('limit')
}

// The news of an agent, and of what else shows it: a task keeps its assignee and a folder keeps its grant, but each is
// shown only while the agent is active and the person sees it.
const withWhereShown = async (db: Tx, id: string, news: ChatDelivery[]): Promise<ChatDelivery[]> => {
  const assigned = await db.selectDistinct({ owner: tasks.owner }).from(tasks).where(eq(tasks.agentId, id))
  const owners = new Set(assigned.map(({ owner }) => owner))
  return [...news, ...news.flatMap(({ to }): ChatDelivery[] => [
    { event: { type: 'docs' }, to },
    ...(owners.has(to) ? [{ event: { for: to, type: 'tasks' as const }, to }] : [])
  ])]
}

// End open work in the archive transaction. Otherwise a quick restore could publish a late
// answer or authorize an old proposal. Keep all messages, receipts and completed decisions. A reply whose agent the AI
// is still choosing isn't this one's, even while it holds its place: it goes on with those left (AgentReplies.choose).
// One the AI gave it goes back unfinished, unless part of its answer is out already (unfinished-choice.ts).
async function pauseAgent(db: Tx, id: string, now: number) {
  await db.update(routines).set({ enabled: false, nextAt: null }).where(eq(routines.agentId, id))
  const given = await endUnfinished(db, eq(agentReplies.agentId, id), now)
  const replies = await db.update(agentReplies).set({ status: 'refused', reason: 'revoked', finishedAt: now })
    .where(and(eq(agentReplies.agentId, id), inArray(agentReplies.status, ['pending', 'running']), sql`${agentReplies.picked} IS DISTINCT FROM 'choosing'`))
    .returning({ id: agentReplies.id, requestedBy: agentReplies.requestedBy, conversationId: agentReplies.conversationId })
  const questions = await db.update(agentQuestions)
    .set({ status: sql`CASE WHEN ${agentQuestions.expiresAt} <= ${now} THEN 'expired' ELSE 'cancelled' END`, answers: null, closedAt: now })
    .where(and(eq(agentQuestions.agentId, id), eq(agentQuestions.status, 'open')))
    .returning({ id: agentQuestions.replyId, requestedBy: agentQuestions.requestedBy, conversationId: agentQuestions.conversationId })
  const approvals = await db.update(toolApprovals)
    .set({ status: sql`CASE WHEN ${toolApprovals.expiresAt} <= ${now} THEN 'expired' ELSE 'revoked' END`, decidedAt: now })
    .where(and(eq(toolApprovals.agentId, id), eq(toolApprovals.status, 'pending')))
    .returning({ id: toolApprovals.replyId, requestedBy: toolApprovals.requestedBy, conversationId: toolApprovals.conversationId })
  return [...given, ...replies, ...questions, ...approvals]
}

// An agent about to be made, each value already as it may be stored. `id`: set by a caller that named it somewhere first.
export interface NewAgent extends Identity {
  id?: string
  name: string
  handle: string
  wiki: AgentWiki
  ai?: AiChoice
  testing: boolean
}

// What an agent does with the web from now on: what was asked, over what it has. Searching takes a page it may open and
// a key to search with, and goes when either is not there to be asked for.
async function webAsked(c: PoolClient, p: { web?: unknown; webSearch?: unknown }, old: { web?: boolean; webSearch?: boolean }): Promise<{ web: boolean; webSearch: boolean }> {
  const web = (p.web ?? old.web) === true
  if (p.webSearch === true && !(web && (await hasSearchKey(drizzleOn(c))))) {
    refuseAgent('no-search')
  }
  return { web, webSearch: web && (p.webSearch ?? old.webSearch) === true }
}

export class PostgresAgents {
  private changes = 0

  // A role refresh reads its own snapshot. The web server retries it if a newer agent event
  // was published while it was reading, so refresh cannot undo that event on open pages.
  get revision(): number {
    return this.changes
  }

  // What add() returned, once its transaction committed.
  announce(out: ChatDelivery[]): void {
    this.changes++
    this.chat.announce(out)
  }

  private readonly services: Pick<AiServices, 'offers'>

  constructor(
    private readonly pool: Pool,
    private readonly chat: PostgresChat,
    private readonly replies?: Pick<AgentReplies, 'archived'>,
    services: Pick<AiServices, 'offers'> = aiServices(undefined)
  ) {
    this.services = services
  }

  // The agents this person sees, oldest first, their instructions only for whoever may manage agents. Someone
  // removed or never here is refused.
  list(actorId: string): Promise<Agent[]> {
    return transaction(
      this.pool,
      async (c) => {
        const actor = (await presentPerson(c, actorId)) ?? refuseAgent('not-allowed')
        const manages = (await permissionsIn(c, actor.id)).includes('manage_agents')
        return visibleAgents(c, actor, manages)
      },
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
    )
  }

  // A new agent, by whoever may manage agents. `handle`: what @ calls it by; unset, made from its name. `wiki`:
  // whether it reads the team wiki; unset, it doesn't. `ai`: the provider and model it answers through; unset, the
  // installation's default. `first`: the installation's first agent, asked for by its owner (first-setup.ts). Asked
  // again from another tab or device, it answers with the agent already here and makes no other.
  // `testing`: seen only by whoever manages agents until release().
  async create(actorId: string, p: { name: unknown; handle?: unknown; wiki?: unknown; ai?: unknown; first?: unknown; testing?: boolean } & AskedIdentity, now = Date.now()): Promise<Agent> {
    const name = agentName(p.name)
    const handle = agentHandle(p.handle, name)
    const { role, look, effort, instructions } = identityOf(p)
    const wiki = agentWiki(p.wiki, 'none')
    const ai = agentAi(p.ai, undefined)
    const testing = p.testing === true
    const { record, out } = await transaction(this.pool, async (c) => {
      await shareAdministration(c)
      await this.manager(c, actorId)
      await c.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      if (p.first === true) {
        const { agentId } = (await beginFirstSetup(c, actorId)) ?? refuseAgent('not-allowed')
        const there = await activeAgent(c, agentId)
        if (there) {
          return { record: there, out: [] }
        }
      }
      return await this.add(c, actorId, { name, handle, role, look, effort, instructions, wiki, testing, ...(ai ? { ai } : {}) }, now)
    })
    this.announce(out)
    return toAgent(record, true)
  }

  // One more agent, in the transaction of whoever calls: it holds the administration and name locks, and checked that
  // `actorId` may manage agents. `out` is for announce(), after the commit.
  async add(c: PoolClient, actorId: string, agent: NewAgent, now: number): Promise<{ record: AgentRecord; out: ChatDelivery[] }> {
    const { id = randomUUID(), name, handle, role, look, effort, instructions, wiki, ai, testing } = agent
    await checkIdentity(c, name, handle, 'create')
    await this.mayUse(c, ai, undefined)
    const row = (
      await c.query<AgentRow>(
        `INSERT INTO agents (id, name, handle, instructions, wiki, ai_provider, ai_model, ai_account, created_by, created_at, updated_at, role, look, effort, testing) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, $12, $13, $14)
         ON CONFLICT (handle) DO NOTHING RETURNING ${AGENT_COLUMNS}`,
        [id, name, handle, instructions, wiki, ...aiValues(ai), actorId, now, role, look, effort, testing]
      )
    ).rows[0]
    if (!row) refuseAgent('name-taken')
    const record = toRecord(row!)
    await this.audit(c, actorId, 'agent.created', record.id, now, ['name', 'handle', 'instructions', ...(role === '' ? [] : ['role']), ...(look === null ? [] : ['look']), ...(effort === 'low' ? [] : ['effort']), ...(wiki !== 'none' ? ['wiki'] : []), ...(ai ? ['ai'] : []), ...(testing ? ['testing'] : [])])
    return { record, out: await this.agentEvents(c, record) }
  }

  // An agent's new name, handle, role, look (`look`: null, the one made from its id), effort, instructions, wiki reading or AI
  // (`ai`: null, the installation's default), by whoever
  // may manage agents. `web`, whether it opens web pages, and `webSearch`, whether it also searches the web, only by the
  // owner or an administrator, who decide what else leaves the server. Searching takes the installation's key and goes
  // when `web` does. Everyone who sees it hears of it. A call that says `wiki`, `web`, `webSearch` or `ai` holds the administration lock alone: a reply being dispatched (which shares
  // it) ends before, and the next reads the new value. Who may manage agents is read under that same lock.
  async update(actorId: string, agentId: string, p: { name?: unknown; handle?: unknown; wiki?: unknown; web?: unknown; webSearch?: unknown; ai?: unknown } & AskedIdentity, now = Date.now()): Promise<Agent> {
    agentWiki(p.wiki, 'none') // refused before any lock
    if (p.web !== undefined && typeof p.web !== 'boolean') {
      refuseAgent('invalid')
    }
    if (p.webSearch !== undefined && typeof p.webSearch !== 'boolean') {
      refuseAgent('invalid')
    }
    const asksWeb = p.web !== undefined || p.webSearch !== undefined
    agentAi(p.ai, undefined)
    const { record, out } = await transaction(this.pool, async (c) => {
      if (p.wiki === undefined && !asksWeb && p.ai === undefined) await shareAdministration(c)
      else await lockAdministration(c)
      const actor = await this.manager(c, actorId, agentId)
      if (asksWeb && !isAdmin(actor)) {
        refuseAgent('not-allowed')
      }
      await c.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      const old = toRecord((await c.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = $1 AND archived_at IS NULL FOR UPDATE`, [agentId])).rows[0] ?? refuseAgent('not-found'))
      const name = p.name === undefined ? old.name : agentName(p.name)
      const handle = p.handle === undefined ? old.handle : agentHandle(p.handle, name)
      const next = identityOf(p, old)
      const wiki = agentWiki(p.wiki, old.wiki)
      const { web, webSearch } = await webAsked(c, p, old)
      const ai = agentAi(p.ai, old.ai)
      const newAi = await this.mayUse(c, ai, old.ai)
      if (name !== old.name || handle !== old.handle) await checkIdentity(c, name, handle, 'edit', agentId)
      const row = (
        await c.query<AgentRow>(`UPDATE agents SET name = $2, handle = $3, instructions = $4, wiki = $5, updated_at = $6, ai_provider = $7, ai_model = $8, ai_account = $9, role = $10, look = $11, effort = $12, web = $13, web_search = $14 WHERE id = $1 RETURNING ${AGENT_COLUMNS}`, [agentId, name, handle, next.instructions, wiki, now, ...aiValues(ai), next.role, next.look, next.effort, web, webSearch])
      ).rows[0]!
      const fields = [name !== old.name && 'name', handle !== old.handle && 'handle', ...identityChanges(next, old), wiki !== old.wiki && 'wiki', web !== (old.web === true) && 'web', webSearch !== (old.webSearch === true) && 'webSearch', newAi && 'ai'].filter((f): f is string => !!f)
      const record = toRecord(row)
      await this.audit(c, actorId, 'agent.updated', record.id, now, fields)
      return { record, out: await this.agentEvents(c, record) }
    })
    this.announce(out)
    return toAgent(record, true)
  }

  // An agent in test goes to the team: from now on whoever sees every agent sees it, and it can be fixed in a channel or
  // given to a team or a person. There is no way back to test, only the archive. Releasing it again changes nothing.
  // Returns who has a DM with it from before losing `manage_agents`: it shows again, so their pages must open again.
  async release(actorId: string, id: string, now = Date.now()): Promise<string[]> {
    const change = await transaction(this.pool, async (c) => {
      await lockAdministration(c)
      await this.manager(c, actorId, id)
      const { rows } = await c.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = $1 AND archived_at IS NULL FOR UPDATE`, [id])
      const old = toRecord(rows[0] ?? refuseAgent('not-found'))
      if (old.testing !== true) {
        return null
      }
      const saw = await this.viewers(c, id)
      const db = drizzleOn(c)
      await db.update(agents).set({ testing: false, updatedAt: now }).where(eq(agents.id, id))
      await this.audit(c, actorId, 'agent.released', id, now, ['testing'])
      const out = await withWhereShown(db, id, await this.agentEvents(c, { ...old, testing: false, updatedAt: now }))
      // A skill only this agent uses is news to whoever sees it now.
      out.push(...out.flatMap(({ event, to }): ChatDelivery[] => (event.type === 'agent' ? [{ event: { type: 'skills_changed' }, to }] : [])))
      const talked = await db.select({ owner: conversations.owner }).from(conversations).where(and(eq(conversations.kind, 'dm'), eq(conversations.name, id)))
      return { out, reopen: talked.flatMap(({ owner }) => (owner !== null && !saw.includes(owner) && out.some(({ to }) => to === owner) ? [owner] : [])) }
    })
    if (change === null) {
      return []
    }
    this.announce(change.out)
    return change.reopen
  }

  // Dispatch, publication, decisions and sends share this lock. Recheck even an idempotent request
  // after taking it, so a stale tab cannot change or learn about an inaccessible agent.
  // Returns who sees or stops seeing it with the change, because only a team gives it to them (a team gives an agent
  // while it is active): their pages must open again.
  async archive(actorId: string, id: string, archived: boolean, now = Date.now()): Promise<string[]> {
    if (typeof archived !== 'boolean' || typeof id !== 'string' || !id.trim() || id.length > 128 || id.includes('\0')) refuseAgent('invalid')
    const change = await transaction(this.pool, async (c) => {
      await lockAdministration(c)
      await this.manager(c, actorId, id)
      await c.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      const old = toRecord((await c.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = $1 FOR UPDATE`, [id])).rows[0] ?? refuseAgent('not-found'))
      if (old.deleted) refuseAgent('not-found')
      if (old.archived === archived) return
      if (!archived) await checkIdentity(c, old.name, old.handle, 'restore', id)
      const db = drizzleOn(c)
      const saw = await this.viewers(c, id)
      await db.update(agents).set({ archivedAt: archived ? now : null, updatedAt: now }).where(eq(agents.id, id))
      if (archived) await new WhatsAppStore(c).dropAgent(id)
      await freeLost(c, permissionsIn)
      const ended = archived ? await pauseAgent(db, id, now) : []
      await this.audit(c, actorId, archived ? 'agent.archived' : 'agent.restored', id, now, ['archived'])
      const out = await withWhereShown(db, id, await this.agentEvents(c, { ...old, archived, updatedAt: now }))
      const see = await this.viewers(c, id)
      return { out, ended, reopen: [...saw.filter((p) => !see.includes(p)), ...see.filter((p) => !saw.includes(p))] }
    })
    if (!change) return []
    this.announce(change.out)
    this.replies?.archived(change.ended)
    return change.reopen
  }

  // Permanent removal needs a base administrator role. A delegated agent
  // manager may archive or restore an agent, but cannot erase its settings.
  async delete(actorId: string, id: string, now = Date.now()): Promise<void> {
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || id.includes('\0')) refuseAgent('invalid')
    const deleted = await transaction(this.pool, async (c) => {
      await lockAdministration(c)
      const actor = (await presentPerson(c, actorId)) ?? refuseAgent('not-allowed')
      if (!isAdmin(actor)) refuseAgent('not-allowed')
      await c.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      const row = (await c.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE id = $1 FOR UPDATE`, [id])).rows[0]
      if (!row || row.deleted_at != null) return
      if (row.archived_at == null) refuseAgent('archive-first')
      const affected = await retireAgent(c, id, now)
      if (!affected) return
      await this.audit(c, actorId, 'agent.deleted', id, now, ['deleted'])
      const events = await this.agentEvents(c, toRecord({ ...row, deleted_at: String(now), updated_at: String(now) }))
      const saw = new Set(events.map(({ to }) => to))
      // A personal reminder's suggested date goes with its routine. Only the
      // affected pages need a refresh, even if they no longer see the agent.
      for (const to of affected.routineOwners) events.push({ to, event: { type: 'docs' } })
      for (const to of affected.taskOwners) events.push({ to, event: { type: 'tasks', for: to } })
      await this.chat.recordAgentDeletion(c, id, now)
      return { events, saw, channels: affected.channels }
    })
    if (!deleted) return
    this.announce(deleted.events)
    for (const { id: channel, led } of deleted.channels) {
      void this.refreshChannel(channel, deleted.saw, led).catch(() => {
        // The deletion already committed. The next opening recovers a failed refresh.
      })
    }
  }

  // An agent of this channel was deleted for good. If it led there, everyone who reads the channel hears how it stands
  // now. Otherwise only whoever saw the agent (`saw`): for the others nothing changed, and they aren't told that
  // something did.
  private async refreshChannel(id: string, saw: ReadonlySet<string>, led: boolean): Promise<void> {
    await this.chat.changeChannel(id, async (c) => {
      await shareAdministration(c)
      const at = await place(c, '', id, 'FOR SHARE')
      if (!at.conversation) {
        return []
      }
      const all = readers(at, at.conversation)
      return await conversationEvents(c, at.conversation, all, led ? all : all.filter((p) => saw.has(p.id)))
    })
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

  // Whether the choice changed. A new one has to be of a connected provider.
  private async mayUse(c: PoolClient, ai: AiChoice | undefined, was: AiChoice | undefined): Promise<boolean> {
    const changed = !sameChoice(ai, was)
    if (changed && ai !== undefined && !(await this.services.offers(drizzleOn(c), ai))) {
      throw new Refusal(L('core.ai.notConnected'))
    }
    return changed
  }

  // Whoever acts, while they may manage agents.
  private async manager(c: PoolClient, actorId: string, agentId?: string): Promise<Person> {
    const actor = await presentPerson(c, actorId)
    if (!actor || !(await permissionsIn(c, actor.id)).includes('manage_agents')) return refuseAgent('not-allowed')
    if (agentId !== undefined && !seesAgent(actor, [], agentId)) refuseAgent('not-found')
    return actor
  }

  // The agent for each person here who sees it, with its instructions only for those who manage agents.
  private async agentEvents(c: PoolClient, record: AgentRecord): Promise<ChatDelivery[]> {
    const everyone = await permissionsOfEveryone(c)
    return (await this.viewers(c, record.id)).map((id) => ({ to: id, event: { type: 'agent', agent: toAgent(record, everyone.get(id)?.includes('manage_agents') ?? false) } }))
  }

  // Who sees this agent now, oldest first.
  private async viewers(c: PoolClient, agentId: string): Promise<string[]> {
    const people = (await c.query<{ id: string; role: Role; access: PersonAccess | null }>('SELECT id, role, effective_access(id, access) AS access FROM people WHERE active ORDER BY created_at, name')).rows
    return people
      .filter((p) => seesAgent({ role: p.role, ...(p.access ? { access: p.access } : {}) }, [], agentId))
      .map((p) => p.id)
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
