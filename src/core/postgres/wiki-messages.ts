// One explicit copy of the selected message. No neighboring messages, thread context, author
// details, attachments or run data are loaded into the wiki.
import { and, eq, exists, gt, isNull, or, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import { seesChannel } from '../../shared/access'
import { L } from '../../shared/lang'
import type { PersonAccess, Role } from '../../shared/types'
import { visibleAt } from '../message-routing'
import { permissionsIn, shareAdministration } from './administration'
import { presentPerson } from './agents'
import { drizzleOn } from './drizzle'
import { accessNow } from './member-access'
import { storedMessage } from './message-store'
import { historyLimit } from './opening'
import { NAME_LOCK } from './person-names'
import { agentReplies, conversations, invites, messages, people } from './schema'
import { transaction } from './transaction'
import { textOf } from './wiki-changes-rules'
import { notAllowed, refuse } from './wiki-rules'
import { addWikiNote } from './wiki-sources'

type Channel = Pick<typeof conversations.$inferSelect, 'id' | 'kind' | 'closed' | 'pair' | 'archived'>
type Reader = { role: Role; access: PersonAccess | null }

// Use the member history boundary even when the requester owns the installation. An open
// channel can be unavailable to a member with picked access or to a pending invitee.
export function sharedMessage(channel: Channel, at: number, limit: number, readers: Reader[], invited: Reader[] = []): boolean {
  if (channel.kind !== 'channel' || channel.pair || channel.closed || channel.archived || !readers.length) return false
  if (!visibleAt({ role: 'member' }, channel, at, limit)) return false
  return [...readers, ...invited].every(({ role, access }) => {
    if (access?.mode === 'picked' && !Array.isArray(access.channels)) return false
    return seesChannel({ role, access: access ?? undefined }, channel.id)
  })
}

export class PostgresWikiMessages {
  constructor(private readonly pool: Pool) {}

  async keepMessage(actorId: string, messageId: string, now = Date.now()): Promise<number> {
    const id = textOf(messageId, 200)
    return transaction(this.pool, async (c) => {
      await shareAdministration(c)
      if (!(await permissionsIn(c, actorId)).includes('post')) return notAllowed()
      const actor = (await presentPerson(c, actorId)) ?? notAllowed()
      const db = drizzleOn(c)
      const ref = (await storedMessage(c, id)) ?? notAllowed()
      // Lock in the same order as agent reads. Closing a channel takes FOR NO KEY UPDATE.
      // Invitations are accepted under NAME_LOCK and can change the audience too.
      const [channel] = await db.select({
        id: conversations.id, kind: conversations.kind, name: conversations.name, closed: conversations.closed,
        pair: conversations.pair, archived: conversations.archived
      }).from(conversations).where(eq(conversations.id, ref.conversationId)).for('share')
      if (!channel) return notAllowed()
      await c.query('SELECT pg_advisory_xact_lock_shared($1)', [NAME_LOCK])
      const readers = await db.select({ role: people.role, access: accessNow }).from(people).where(isNull(people.removedAt))
      const invited = await db.select({ role: invites.role, access: sql<PersonAccess | null>`${invites.access}` }).from(invites)
        .where(and(isNull(invites.usedAt), isNull(invites.revokedAt), gt(invites.expiresAt, now)))
      if (!sharedMessage(channel, ref.at, await historyLimit(c), readers, invited)) return notAllowed()

      // A failed run also writes a message under the agent's name. Only an answer recorded as
      // completed for this agent and channel may be published.
      const completed = db.select({ id: agentReplies.id }).from(agentReplies).where(and(
        eq(agentReplies.answerId, id), eq(agentReplies.conversationId, channel.id),
        eq(agentReplies.agentId, messages.authorId), eq(agentReplies.status, 'done')
      ))
      const [message] = await db.select({ text: messages.text }).from(messages).where(and(
        eq(messages.id, id), eq(messages.conversationId, channel.id), eq(messages.at, ref.at),
        or(eq(messages.authorKind, 'person'), and(eq(messages.authorKind, 'agent'), exists(completed)))
      )).for('share')
      if (!message) return notAllowed()
      if (!message.text.trim()) return refuse(L('core.postgresWiki.emptyMessage'))
      await addWikiNote(db, actor, { title: `#${channel.name}`, text: message.text }, now)
      return 0 // The RPC counts change packages. Saving a source alone produces none.
    })
  }
}
