// QR numbers, contacts and text in one installation. The caller owns the transaction,
// checks the actor and decides which arrivals may be stored before calling addMessage.
import { and, countDistinct, desc, eq, getTableColumns, gte, ilike, inArray, isNotNull, isNull, lt, max, notInArray, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import { ACCESS_MAX, ALL_CHATS, CHAT_ID_MAX, clampSettings, type WhatsAppAccess, type WhatsAppChat, type WhatsAppMessage, type WhatsAppSendMode } from '../../shared/whatsapp'
import { REACTION_PREFIX, type ChatAnchor, type ChatPatch, type NumberRow, type StoredMessage } from '../whatsapp/store-types'
import { keep } from '../whatsapp/wire'
import { drizzleOn, type Tx } from './drizzle'
import { agents, whatsappAccess as grants, whatsappChats as chats, whatsappEvents as events, whatsappMessages as messages, whatsappNumbers as numbers } from './schema'

const DAY = 86_400_000
export const WHATSAPP_RETENTION_MS = 90 * DAY
const contact = (id: string) => id.length <= CHAT_ID_MAX && keep(id)
const inChat = (numberId: string, chat: string) => and(eq(messages.numberId, numberId), eq(messages.chat, chat))
const active = and(eq(agents.id, grants.agentId), isNull(agents.archivedAt))

function numberOf(r: typeof numbers.$inferSelect): NumberRow {
  return {
    id: r.id, kind: 'qr', name: r.name, description: r.description, createdAt: r.createdAt,
    settings: clampSettings(r.settings), ...(r.phone ? { phone: r.phone } : {})
  }
}

function chatOf(r: typeof chats.$inferSelect): WhatsAppChat {
  return {
    id: r.id, name: r.name || r.phone || r.id.split('@')[0] || r.id,
    ...(r.phone ? { phone: r.phone } : {}),
    ...(r.lastAt !== null ? { lastAt: r.lastAt } : {}),
    ...(r.inboundAt !== null ? { inboundAt: r.inboundAt } : {})
  }
}

type MessageRow = typeof messages.$inferSelect & { quotedText: string | null }

function messageOf(r: MessageRow): WhatsAppMessage {
  return {
    id: r.id, chat: r.chat, fromMe: r.fromMe, text: r.text, at: r.at,
    ...(r.agentId ? { agentId: r.agentId } : {}),
    ...(r.media ? { media: r.media } : {}),
    ...(r.quotedId ? { quoted: { id: r.quotedId, text: (r.quotedText ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) } } : {}),
    ...(r.edited ? { edited: true } : {}),
    ...(r.deleted ? { deleted: true } : {})
  }
}

function stored(r: MessageRow): StoredMessage {
  return { ...messageOf(r), ...(r.first ? { first: true } : {}) }
}

export class WhatsAppStore {
  private readonly db: Tx

  constructor(c: PoolClient) {
    this.db = drizzleOn(c)
  }

  async numbers(): Promise<NumberRow[]> {
    return (await this.db.select().from(numbers).orderBy(numbers.createdAt, numbers.id)).map(numberOf)
  }

  async number(id: string): Promise<NumberRow | undefined> {
    const [row] = await this.db.select().from(numbers).where(eq(numbers.id, id))
    return row && numberOf(row)
  }

  // Take before checking grants or daily limits for a write. Serializes decisions
  // on this number, while foreign keys can still check that the number exists.
  async lockNumber(id: string): Promise<NumberRow | undefined> {
    const [row] = await this.db.select().from(numbers).where(eq(numbers.id, id)).for('no key update')
    return row && numberOf(row)
  }

  async addNumber(n: NumberRow): Promise<void> {
    if (n.kind !== 'qr' || n.cloud) throw new Error('Expected a QR number')
    const { id, name, description, phone, settings, createdAt } = n
    await this.db.insert(numbers).values({ id, name, description, phone, settings: clampSettings(settings), createdAt })
  }

  // Changes to the account or its grants invalidate other open editors.
  // Incoming contacts and messages leave their revision alone.
  async revision(id: string): Promise<string> {
    const [row] = await this.db.select({ revision: numbers.revision }).from(numbers).where(eq(numbers.id, id))
    if (!row) throw new Error('Unknown WhatsApp number')
    return row.revision
  }

  private async changed(ids: string[]): Promise<void> {
    if (ids.length) await this.db.update(numbers).set({ revision: sql`gen_random_uuid()` }).where(inArray(numbers.id, ids))
  }

  async updateNumber(id: string, patch: Partial<Pick<NumberRow, 'name' | 'description' | 'phone' | 'settings'>>): Promise<void> {
    const { name, description, phone, settings } = patch
    if (name === undefined && description === undefined && phone === undefined && settings === undefined) return
    await this.db.update(numbers).set({ revision: sql`gen_random_uuid()`, name, description, phone, settings: settings && clampSettings(settings) }).where(eq(numbers.id, id))
  }

  async removeNumber(id: string): Promise<void> {
    await this.db.delete(numbers).where(eq(numbers.id, id))
  }

  async prune(now = Date.now()): Promise<void> {
    await this.db.delete(messages).where(lt(messages.at, now - WHATSAPP_RETENTION_MS))
    await this.db.delete(events).where(lt(events.at, now - 7 * DAY))
  }

  async chats(numberId: string, ids?: readonly string[]): Promise<WhatsAppChat[]> {
    if (ids && !ids.length) return []
    const rows = await this.db.select().from(chats).where(and(
      eq(chats.numberId, numberId), ids && inArray(chats.id, [...ids])
    ))
      .orderBy(desc(sql`coalesce(${chats.lastAt}, 0)`), chats.name, chats.id)
    return rows.map(chatOf)
  }

  async chat(numberId: string, id: string): Promise<WhatsAppChat | undefined> {
    const [row] = await this.db.select().from(chats).where(and(eq(chats.numberId, numberId), eq(chats.id, id)))
    return row && chatOf(row)
  }

  // A profile name only fills an empty name. Apply the merge to the current
  // row under the write lock so concurrent history cannot move times back.
  async upsertChat(numberId: string, p: ChatPatch): Promise<void> {
    if (!contact(p.id)) return
    const name = p.name?.trim()
    await this.db.insert(chats).values({
      numberId, id: p.id, name: name || p.softName?.trim() || '', phone: p.phone, lastAt: p.lastAt, inboundAt: p.inboundAt
    }).onConflictDoUpdate({
      target: [chats.numberId, chats.id],
      set: {
        name: name || sql`coalesce(nullif(${chats.name}, ''), excluded.name)`,
        phone: p.phone,
        lastAt: sql`greatest(${chats.lastAt}, excluded.last_at)`,
        inboundAt: sql`greatest(${chats.inboundAt}, excluded.inbound_at)`
      }
    })
  }

  async setAnchor(numberId: string, chat: string, { id, fromMe, at }: ChatAnchor): Promise<void> {
    if (!contact(chat) || !id) return
    const anchor = { id, fromMe, at }
    await this.db.insert(chats).values({ numberId, id: chat, anchor }).onConflictDoUpdate({
      target: [chats.numberId, chats.id],
      set: { anchor },
      setWhere: sql`${chats.anchor} is null or (${chats.anchor}->>'at')::bigint > ${at}`
    })
  }

  async anchor(numberId: string, chat: string): Promise<ChatAnchor | undefined> {
    const [row] = await this.db.select({ anchor: chats.anchor }).from(chats).where(and(eq(chats.numberId, numberId), eq(chats.id, chat)))
    return row?.anchor ?? undefined
  }

  async access(numberId: string): Promise<WhatsAppAccess[]> {
    return this.db.select({ agentId: grants.agentId, chat: grants.chat, level: grants.level, send: grants.send })
      .from(grants).innerJoin(agents, active).where(eq(grants.numberId, numberId)).orderBy(grants.agentId, grants.chat)
  }

  async setAccess(numberId: string, rows: readonly WhatsAppAccess[]): Promise<void> {
    if (rows.length > ACCESS_MAX || rows.some(r => r.chat !== ALL_CHATS && !contact(r.chat))) throw new Error('Invalid WhatsApp access')
    // Two replacements starting from an empty list must never result in their union.
    if (!await this.lockNumber(numberId)) throw new Error('Unknown WhatsApp number')
    const ids = [...new Set(rows.map(r => r.agentId))]
    if (ids.length) {
      const found = await this.db.select({ id: agents.id }).from(agents)
        .where(and(inArray(agents.id, ids), isNull(agents.archivedAt))).orderBy(agents.id).for('share')
      if (found.length !== ids.length) throw new Error('Unknown or archived agent')
    }
    const previous = await this.db.delete(grants).where(eq(grants.numberId, numberId)).returning()
    if (rows.length) await this.db.insert(grants).values(rows.map(({ agentId, chat, level, send }) => ({ numberId, agentId, chat, level, send })))
    await this.eraseRevokedMessages(previous)
    await this.changed([numberId])
  }

  async setSend(numberId: string, agentId: string, chat: string, send: WhatsAppSendMode): Promise<void> {
    await this.lockNumber(numberId)
    const updated = await this.db.update(grants).set({ send }).where(and(
      eq(grants.numberId, numberId), eq(grants.agentId, agentId), eq(grants.chat, chat), eq(grants.level, 'reply'),
      inArray(grants.agentId, this.db.select({ id: agents.id }).from(agents).where(isNull(agents.archivedAt)))
    )).returning({ id: grants.numberId })
    if (updated.length) await this.changed([numberId])
  }

  async hasAgent(agentId: string): Promise<boolean> {
    const rows = await this.db.select({ id: agents.id }).from(grants).innerJoin(agents, active).where(eq(grants.agentId, agentId)).limit(1)
    return rows.length > 0
  }

  async dropAgent(agentId: string): Promise<void> {
    await this.db.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for('update')
    const previous = await this.db.delete(grants).where(eq(grants.agentId, agentId)).returning()
    await this.eraseRevokedMessages(previous)
    await this.changed([...new Set(previous.map(r => r.numberId))])
  }

  private readChats(numberId: string, chat?: string) {
    return this.db.select({ chat: grants.chat }).from(grants).innerJoin(agents, active)
      .where(and(eq(grants.numberId, numberId), eq(grants.level, 'read'), chat === undefined ? undefined : eq(grants.chat, chat)))
  }

  // A replacement holds the number lock, and archiving holds the exclusive
  // administration lock. Check the final grants before releasing either.
  private async eraseRevokedMessages(previous: (typeof grants.$inferSelect)[]): Promise<void> {
    const affected = new Map<string, Set<string>>()
    for (const { numberId, chat, level } of previous) {
      if (level !== 'read' || chat === ALL_CHATS) continue
      const ids = affected.get(numberId) ?? new Set<string>()
      ids.add(chat)
      affected.set(numberId, ids)
    }
    for (const [numberId, ids] of affected) {
      await this.db.delete(messages).where(and(
        eq(messages.numberId, numberId), inArray(messages.chat, [...ids]), notInArray(messages.chat, this.readChats(numberId))
      ))
    }
  }

  async hasReadGrant(numberId: string, chat: string): Promise<boolean> {
    if (!contact(chat)) return false
    const rows = await this.readChats(numberId, chat).limit(1)
    return rows.length > 0
  }

  async readable(numberId: string, chat: string): Promise<boolean> {
    if (!contact(chat)) return false
    const rows = await this.db.select({ id: agents.id }).from(grants).innerJoin(agents, active)
      .where(and(eq(grants.numberId, numberId), inArray(grants.chat, [chat, ALL_CHATS]))).limit(1)
    return rows.length > 0
  }

  async addMessage(numberId: string, m: StoredMessage): Promise<boolean> {
    if (!contact(m.chat) || !m.id) return false
    await this.db.insert(chats).values({ numberId, id: m.chat }).onConflictDoNothing()
    // Reactions include words from the target, so reject a late reaction after a retraction.
    if (m.id.startsWith(REACTION_PREFIX)) {
      const target = m.quoted?.id ?? m.id.slice(REACTION_PREFIX.length).split(':')[0]
      if (!target) return false
      const [parent] = await this.db.select({ deleted: messages.deleted }).from(messages)
        .where(and(inChat(numberId, m.chat), eq(messages.id, target))).for('share')
      if (parent?.deleted) return false
    }
    const added = await this.db.insert(messages).values({
      numberId, chat: m.chat, id: m.id, fromMe: m.fromMe, text: m.deleted ? '' : m.text, at: m.at,
      agentId: m.agentId, first: m.first, media: m.media, quotedId: m.quoted?.id, edited: m.edited, deleted: m.deleted
    }).onConflictDoNothing().returning({ id: messages.id })
    return added.length > 0
  }

  // Store only the reference. A late reply cannot bring back the words of a
  // retracted, expired or inaccessible message, even before the next sweep.
  private withQuote() {
    const source = alias(messages, 'source')
    return this.db.select({ ...getTableColumns(messages), quotedText: source.text }).from(messages)
      .leftJoin(source, and(
        eq(source.numberId, messages.numberId), eq(source.chat, messages.chat), eq(source.id, messages.quotedId),
        eq(messages.deleted, false), eq(source.deleted, false), gte(source.at, Date.now() - WHATSAPP_RETENTION_MS)
      ))
  }

  async messages(numberId: string, chat: string, limit: number): Promise<WhatsAppMessage[]> {
    const rows = await this.withQuote().where(inChat(numberId, chat)).orderBy(desc(messages.at), desc(messages.seq)).limit(limit)
    return rows.reverse().map(messageOf)
  }

  async message(numberId: string, chat: string, idOrShort: string): Promise<StoredMessage | undefined> {
    const key = idOrShort.trim().replace(/^\(?#?/, '').replace(/\)$/, '')
    if (!key || key.length > 200) return undefined
    const scope = inChat(numberId, chat)
    const [exact] = await this.withQuote().where(and(scope, eq(messages.id, key)))
    if (exact) return stored(exact)
    if (key.length < 6) return undefined
    const literal = key.replace(/[\\%_]/g, c => `\\${c}`)
    const matches = await this.withQuote()
      .where(and(scope, or(ilike(messages.id, literal + '%'), ilike(messages.id, '%' + literal)))).limit(2)
    return matches.length === 1 ? stored(matches[0]!) : undefined
  }

  async lastInbound(numberId: string, chat: string): Promise<string | undefined> {
    const [last] = await this.db.select({ id: messages.id }).from(messages)
      .where(and(inChat(numberId, chat), eq(messages.fromMe, false), eq(messages.deleted, false), sql`not starts_with(${messages.id}, ${REACTION_PREFIX})`))
      .orderBy(desc(messages.at), desc(messages.seq)).limit(1)
    return last?.id
  }

  async messageById(numberId: string, id: string): Promise<StoredMessage | undefined> {
    const [row] = await this.withQuote().where(and(eq(messages.numberId, numberId), eq(messages.id, id))).orderBy(messages.seq).limit(1)
    return row && stored(row)
  }

  async setText(numberId: string, chat: string, id: string, text: string, edited: boolean): Promise<boolean> {
    const updated = await this.db.update(messages).set({ text, edited })
      .where(and(inChat(numberId, chat), eq(messages.id, id), eq(messages.deleted, false))).returning({ id: messages.id })
    return updated.length > 0
  }

  async setDeleted(numberId: string, chat: string, id: string): Promise<{ found: boolean }> {
    const scope = inChat(numberId, chat)
    const updated = await this.db.update(messages).set({ deleted: true, text: '' })
      .where(and(scope, eq(messages.id, id))).returning({ id: messages.id })
    if (!updated.length) return { found: false }
    await this.db.delete(messages).where(and(scope, sql`starts_with(${messages.id}, ${REACTION_PREFIX + id + ':'})`))
    return { found: true }
  }

  async sentToday(numberId: string, since: number): Promise<number> {
    const sent = await this.db.$count(messages, and(eq(messages.numberId, numberId), isNotNull(messages.agentId), gte(messages.at, since)))
    return sent + await this.eventsToday(numberId, 'edit', since)
  }

  async newToday(numberId: string, since: number): Promise<number> {
    const [row] = await this.db.select({ n: countDistinct(messages.chat) }).from(messages)
      .where(and(eq(messages.numberId, numberId), isNotNull(messages.agentId), eq(messages.first, true), gte(messages.at, since)))
    return row!.n
  }

  async contactedToday(numberId: string, chat: string, since: number): Promise<boolean> {
    const rows = await this.db.select({ id: messages.id }).from(messages)
      .where(and(inChat(numberId, chat), isNotNull(messages.agentId), gte(messages.at, since))).limit(1)
    return rows.length > 0
  }

  async addEvent(numberId: string, kind: 'reaction' | 'edit', at = Date.now()): Promise<void> {
    await this.db.insert(events).values({ numberId, kind, at })
  }

  private async eventsToday(numberId: string, kind: 'reaction' | 'edit', since: number): Promise<number> {
    return this.db.$count(events, and(eq(events.numberId, numberId), eq(events.kind, kind), gte(events.at, since)))
  }

  async reactionsToday(numberId: string, since: number): Promise<number> {
    return this.eventsToday(numberId, 'reaction', since)
  }

  async lastHuman(numberId: string, since: number): Promise<Map<string, number>> {
    const rows = await this.db.select({ chat: messages.chat, at: max(messages.at) }).from(messages).where(and(
      eq(messages.numberId, numberId), eq(messages.fromMe, true), isNull(messages.agentId),
      sql`not starts_with(${messages.id}, ${REACTION_PREFIX})`, gte(messages.at, since)
    )).groupBy(messages.chat)
    return new Map(rows.map(r => [r.chat, r.at!]))
  }
}
