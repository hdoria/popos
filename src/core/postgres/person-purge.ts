// The caller holds the administration lock and has checked who may remove or purge.
import { and, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { AdministrationRefusal } from '../../shared/administration'
import { L } from '../../shared/lang'
import { freeHolds } from './browser-holds'
import { forgetCompanyAccount } from './company-accounts'
import { drizzleOn } from './drizzle'
import { forgetEmailOf } from './person-emails'
import { forgetWordsSavedAs } from './proposal-words'
import {
  agentMemories, agentReplies, aiUsage, browserSessionPeople, conversations, documentEvents, documentFolderAccess, documentFolders, documents, documentVersions,
  documentArrivals, emailOutbox, madeReceipts, messageNotices, messageReceipts, people, personalMemories, personKeys, pushDevices, readState, routines, routineWatchers, tasks, teamCardComments, teamCards, toolApprovals, unread
} from './schema'

const ownDms = (id: string) => and(eq(conversations.owner, id), eq(conversations.kind, 'dm'))

async function clearPersonalItems(c: PoolClient, id: string): Promise<void> {
  const db = drizzleOn(c)
  await db.delete(personalMemories).where(eq(personalMemories.owner, id))
  await db.delete(tasks).where(eq(tasks.owner, id))
  await freeHolds(c, { personId: id })
  await db.delete(browserSessionPeople).where(eq(browserSessionPeople.personId, id))
}

// Ordinary removal keeps the DM transcript. A later purge can also cover older removals.
export async function clearPrivateContext(c: PoolClient, id: string): Promise<void> {
  const db = drizzleOn(c)
  await db.update(conversations).set({ summary: null, summaryAt: null, summaryThrough: null }).where(ownDms(id))
  await c.query(`UPDATE messages m SET thread_summary = NULL, thread_summary_at = NULL, thread_summary_until = NULL, thread_summary_through = NULL
    FROM conversations c WHERE c.id = m.conversation_id AND c.kind = 'dm' AND c.owner = $1 AND m.thread_summary_at IS NOT NULL`, [id])
  // What agents keep of what they said in private, and what they proposed to keep.
  const dms = db.select({ id: conversations.id }).from(conversations).where(ownDms(id))
  await db.delete(agentMemories).where(inArray(agentMemories.conversationId, dms))
  await db.update(toolApprovals).set({ args: sql`'{}'::jsonb` }).where(and(eq(toolApprovals.tool, 'remember'), inArray(toolApprovals.conversationId, dms)))
  await clearPersonalItems(c, id)
  // The keys stay until the purge, so these browsers read that they were signed out. Where they were told of messages
  // goes now.
  await db.delete(pushDevices).where(inArray(pushDevices.keyHash, db.select({ hash: personKeys.hash }).from(personKeys).where(eq(personKeys.personId, id))))
}

export async function purgeRemoved(c: PoolClient, id: string, now: number): Promise<void> {
  const db = drizzleOn(c)
  const [removed] = await db.update(people)
    .set({ purgedAt: now, prefs: {}, about: '', picture: null, access: null })
    .where(and(eq(people.id, id), ne(people.role, 'owner'), isNotNull(people.removedAt), isNull(people.purgedAt)))
    .returning({ id: people.id })
  if (!removed) throw new AdministrationRefusal('not-found', L('core.people.onlyARemovedPersonsDataCan'))

  // Keep the hashes so a browser with an old cookie still gets the signed-out response.
  await c.query(`WITH keys AS (
      DELETE FROM person_keys WHERE person_id = $1 RETURNING hash, person_id
    ) INSERT INTO revoked_keys (hash, person_id, revoked_at)
      SELECT hash, person_id, $2 FROM keys ON CONFLICT (hash) DO NOTHING`, [id, now])

  await forgetEmailOf(c, id)
  await forgetCompanyAccount(c, id)
  await db.delete(emailOutbox).where(eq(emailOutbox.personId, id))
  await clearPersonalItems(c, id)
  // What the installation spent stays, without whom it was for.
  await db.update(aiUsage).set({ personId: null }).where(eq(aiUsage.personId, id))
  // So do the cards of a team's board, without who was on them or wrote them.
  await db.update(teamCards).set({ personId: null }).where(eq(teamCards.personId, id))
  await db.update(teamCards).set({ createdBy: null }).where(eq(teamCards.createdBy, id))
  // And what they said on those cards, without their name.
  await db.update(teamCardComments).set({ personId: null }).where(eq(teamCardComments.personId, id))
  await db.delete(documentArrivals).where(eq(documentArrivals.personId, id))
  await db.delete(routineWatchers).where(eq(routineWatchers.personId, id))
  await db.delete(routines).where(and(eq(routines.owner, id), eq(routines.scope, 'me')))
  await db.delete(readState).where(eq(readState.personId, id))
  await db.delete(unread).where(eq(unread.personId, id))
  await db.delete(messageNotices).where(eq(messageNotices.personId, id))
  await db.delete(messageReceipts).where(eq(messageReceipts.personId, id))
  await db.delete(madeReceipts).where(eq(madeReceipts.personId, id))

  // DM deletion cascades through messages, files, routines, replies, approvals and question drafts.
  // In channels the private direction for a retry goes, and what they were asked to approve in a service, for their
  // board, for the wiki, for a folder or for an agent to remember, whose words only they could read. A page they approved
  // stays in the wiki and a document in its team folder, as any they saved. Published answers stay, and so does what an
  // agent keeps there, which is the channel's.
  await db.delete(conversations).where(ownDms(id))
  await db.update(agentReplies).set({ retryNote: null })
    .where(and(eq(agentReplies.requestedBy, id), isNotNull(agentReplies.retryNote)))
  await db.delete(toolApprovals).where(and(eq(toolApprovals.requestedBy, id), inArray(toolApprovals.tool, ['service_propose', 'create_task', 'create_wiki_page', 'edit_wiki_page', 'create_document', 'remember'])))
  // So does the topic of a channel proposed to them: free text on a card only they read.
  await db.update(toolApprovals).set({ args: sql`${toolApprovals.args} - 'topic'` })
    .where(and(eq(toolApprovals.requestedBy, id), eq(toolApprovals.tool, 'create_channel')))

  // One of their files may be what an agent proposed to somebody else, before it came to them.
  const own = await db.select({ id: documents.id }).from(documents).where(eq(documents.owner, id))
  await forgetWordsSavedAs(c, own.map((d) => d.id))
  // Documents reference their folders. A file moved to the team can still have private history.
  await db.delete(documents).where(eq(documents.owner, id))
  await db.delete(documentFolders).where(eq(documentFolders.owner, id))
  await db.delete(documentFolderAccess).where(eq(documentFolderAccess.personId, id))
  await db.delete(documentVersions).where(eq(documentVersions.privateTo, id))
  await db.delete(documentEvents).where(eq(documentEvents.privateTo, id))
}
