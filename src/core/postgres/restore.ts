// What a restored copy goes through before anyone signs in to it (docs/postgres-restore.md). Used by the disposable
// proof and by `server.js reconcile`, which restores a company's installation (docs/backup.md).
import { isDeepStrictEqual } from 'node:util'
import { eq, inArray, isNotNull, sql } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { lockAdministration, PostgresAdministration } from './administration'
import { retireAgent } from './agent-deletion'
import { freeHolds } from './browser-holds'
import { ensureKeeper } from './channel-keeper'
import { eraseConversation } from './conversation-removal'
import { drizzleOn } from './drizzle'
import { forgetWordsOf } from './proposal-words'
import type { RevocationLog } from './revocations'
import { agentQuestions, agentReplies, agents, aiAccounts, aiConnections, browserSessionPeople, browserSessionTeams, callPeople, calls, companyAccounts, companySignIn, computerAccess, connectorAccess, connectors, documentFolderAgentAccess, documentFolders, emailCodes, emailLimits, knownBrowsers, emailOutbox, personEmails, routines, runners, skills, toolApprovals, webSearch, whatsappNumbers } from './schema'
import { type AccessList, checkAccessList, folderLevels, lesser, permissionsOf, readAccessList, seenBy } from './standing'
import { transaction } from './transaction'

export interface Reconciled {
  // The registry's revocations the copy didn't hold, taken away again, by id; the keys that stopped opening
  // anything and the invites taken back.
  reapplied: string[]
  keysRevoked: number
  invitesRevoked: number
}

// Before anyone signs in to a restored database: takes away again the registry's revocations the copy doesn't
// hold, in the order they were recorded, and records them as done; then makes every key the copy held stop
// opening anything and takes back every invite still open. All in one transaction. A revocation the copy holds
// and the registry doesn't means the registry is not complete for this copy, and nothing is done.
//
// Taking one away again never gives anyone more than the copy did: from a closed channel, it takes out who the
// revocation took out; an open channel becomes closed, with the people the revocation left in it, among those
// still here. Changes that gave access after the copy are not in the registry and are not redone.
export async function reconcile(admin: Pool, log: RevocationLog, now: number): Promise<Reconciled> {
  const recorded = log.read()
  return transaction(admin, async (c) => {
    const held = (await c.query<{ id: string; conversation_id: string | null; agent_id: string | null }>(
      `SELECT id, conversation_id, NULL::text AS agent_id FROM channel_revocations
       UNION ALL SELECT id, NULL, agent_id FROM agent_revocations`
    )).rows
    const known = new Map(recorded.map((r) => [r.id, r]))
    const missing = held.filter((row) => {
      const entry = known.get(row.id)
      return !entry || ('agentId' in entry ? entry.agentId !== row.agent_id : entry.conversationId !== row.conversation_id)
    }).map((row) => row.id)
    if (missing.length) throw new Error(`The revocation registry ${log.path} lacks ${missing.length} revocation(s) the copy holds (${missing.slice(0, 3).join(', ')}); refusing it`)
    const done = new Set(held.map((row) => row.id))
    const reapplied: string[] = []
    const retired: string[] = []
    for (const [i, r] of recorded.entries()) {
      if (done.has(r.id)) continue
      if ('agentId' in r) {
        // Even an agent created after this snapshot counts as reconciled. Never recreate it.
        await retireAgent(c, r.agentId, r.at)
        retired.push(r.agentId)
        await c.query('INSERT INTO agent_revocations (id, agent_id, at) VALUES ($1, $2, $3)', [r.id, r.agentId, r.at])
        reapplied.push(r.id)
        continue
      }
      const conv = (await c.query<{ kind: string; closed: boolean; pair: boolean }>('SELECT kind, closed, pair FROM conversations WHERE id = $1 FOR UPDATE', [r.conversationId])).rows[0]
      if (r.deleted && conv) {
        if (conv.pair) throw new Error('The revocation registry cannot delete a conversation between two people')
        await eraseConversation(c, r.conversationId)
      } else if (conv?.kind === 'channel' && !conv.pair) {
        if (conv.closed) {
          await c.query('DELETE FROM conversation_people WHERE conversation_id = $1 AND person_id = ANY($2)', [r.conversationId, r.removed])
        } else {
          // Open in the copy: closed now to its later people who read it in the copy (still here, and not
          // restricted to other channels), which narrows it.
          await c.query('DELETE FROM conversation_people WHERE conversation_id = $1', [r.conversationId])
          await c.query(
            `INSERT INTO conversation_people (conversation_id, person_id, joined_at)
              SELECT $1, p.id, $3 FROM (SELECT id, role, removed_at, effective_access(id, access) AS sees FROM people) p
               WHERE p.id = ANY($2) AND NOT p.id = ANY($4) AND p.removed_at IS NULL
                 AND (p.role <> 'member' OR p.sees IS NULL OR p.sees->>'mode' IS DISTINCT FROM 'picked' OR coalesce(p.sees->'channels', '[]') ? $1)`,
            [r.conversationId, r.members, r.at, r.removed]
          )
          await c.query('UPDATE conversations SET closed = true WHERE id = $1', [r.conversationId])
        }
        // Entries of one channel commit in the order they were recorded. So one the copy lacks, before one it holds,
        // never committed: what it takes away stays taken, and who it names never looked after the channel.
        const superseded = recorded.slice(i + 1).some((later) => done.has(later.id) && later.conversationId === r.conversationId)
        await ensureKeeper(c, r.conversationId, r.at, superseded ? undefined : r.keeper)
      }
      await c.query('INSERT INTO channel_revocations (id, conversation_id, at) VALUES ($1, $2, $3)', [r.id, r.conversationId, r.at])
      reapplied.push(r.id)
    }
    const db = drizzleOn(c)
    // The registry omits changes to read grants. Any agent's access may have been revoked
    // since the copy, including grants held by archived agents or on nested folders.
    await db.update(agents).set({ wiki: 'none' }).where(eq(agents.wiki, 'read'))
    await db.update(agents).set({ web: false, webSearch: false }).where(eq(agents.web, true))
    await db.delete(documentFolderAgentAccess)
    await db.update(documentFolders).set({ allAgents: null }).where(isNotNull(documentFolders.allAgents))
    // A key may have been replaced or removed since the copy. It answers again once an administrator checks it.
    await db.update(aiConnections).set({ status: 'review' })
    // Nor does anyone search the web with the key of the copy before that.
    await db.update(webSearch).set({ status: 'review' })
    // A subscription's sign-in is never in a copy (docs/adr/0012): its person signs in to it again. They may have
    // stopped answering everyone through it since the copy.
    await db.update(aiAccounts).set({ status: 'signed-out', limitedUntil: null, usage: null, audience: 'owner' })
    // The same for a connector and its sign-in. Which agents use it is given again, like the other grants above.
    await db.update(connectors).set({ status: 'review' })
    await db.delete(connectorAccess)
    // A browser's sign-ins are never in a copy (docs/adr/0017), but this server may still have newer ones. Who may use
    // them is given again.
    await db.delete(browserSessionPeople)
    await db.delete(browserSessionTeams)
    await freeHolds(c)
    // A runner's key may have been taken away since the copy. Each one is connected again, with a new key.
    await db.delete(runners)
    await db.delete(computerAccess)
    // A phone may have been unlinked since the copy. Its grants, contacts, messages and events cascade.
    await db.delete(whatsappNumbers)
    // The recipe or its assignments may have been withdrawn after the copy.
    await db.update(skills).set({ state: 'archived', updatedAt: sql`greatest(${skills.updatedAt} + 1, ${now})` })
      .where(eq(skills.state, 'active'))
    // The original may have run or cancelled a routine after the snapshot. Keep its schedule for review.
    await db.update(routines).set({ enabled: false, nextAt: null })
    // The original server may have dispatched these calls since the recovery point. Only an ordinary
    // restart may resume them. Keep the requests and completed replies in the restored history.
    await db.update(agentReplies)
      .set({ status: 'failed', reason: 'interrupted', finishedAt: now })
      .where(inArray(agentReplies.status, ['pending', 'running']))
    // Nobody is in the calls the copy held. A room that is still there gets closed when the server starts.
    await db.delete(callPeople)
    await db.update(calls).set({ state: 'ending' })
    // A decision made after the snapshot must not become available for a second approval.
    await db.update(toolApprovals)
      .set({ status: 'expired', decidedAt: now })
      .where(eq(toolApprovals.status, 'pending'))
    // What an agent retired just now had waiting ended only here.
    await forgetWordsOf(c, retired)
    // A call to a service that was running then has ended on the original server. Nothing here knows how.
    await db.update(toolApprovals).set({ status: 'unknown' }).where(eq(toolApprovals.status, 'running'))
    // A restored question may already have received an answer on the original server.
    await db.update(agentQuestions)
      .set({ status: 'expired', answers: null, closedAt: now })
      .where(eq(agentQuestions.status, 'open'))
    // An address may have been replaced since the copy, because its mailbox was no longer that person's. Everyone comes
    // back with a link and confirms theirs again.
    await db.delete(emailOutbox)
    await db.delete(emailCodes)
    await db.delete(emailLimits)
    await db.delete(knownBrowsers)
    await db.delete(personEmails)
    // The company may sign in elsewhere by now, and an account there may be someone else's: the owner connects it again
    // and each person links theirs.
    await db.delete(companyAccounts)
    await db.delete(companySignIn)
    const keys = await c.query('DELETE FROM person_keys')
    // Taken back, not deleted: the first invite still sets the history limit.
    const invites = await c.query('UPDATE invites SET revoked_at = $1, email = NULL WHERE used_at IS NULL AND revoked_at IS NULL', [now])
    return { reapplied, keysRevoked: keys.rowCount ?? 0, invitesRevoked: invites.rowCount ?? 0 }
  })
}

// What was taken away again, by name, for whoever restores to read.
export interface Lowered {
  removed: string[]
  suspended: string[] // suspended again
  noSuspended: boolean // whether the list couldn't tell who was
  stillSuspended: string[] // in the copy, and reactivated since
  purged: string[]
  demoted: string[]
  agents: string[] // archived again
  teams: string[] // deleted again
  noTeams: boolean // whether the list couldn't tell if they still existed
  members: string[] // the permissions every member had and no longer has
  cut: {
    name: string
    permissions: string[]
    // Of those, the ones they still had later, through another role: cut because this can't tell how to keep them.
    more: string[]
    sees: boolean // whether the agents and channels they see were narrowed
    still: string[] // of the ones they lost, those they still saw later, by their selection or a team
    teams: { name: string; in: boolean }[] // left again, or, still in, no longer managed
    folders: { path: string; now: 'view' | null }[]
  }[]
}

// Everything taken away after the copy, taken away again: removals, suspensions, purges and demotions by the owner under the usual
// rules, then every grant the later list lacks. It never gives anyone more than the copy did. Run after reconcile, so
// what these change is already closed.
export async function applyStanding(admin: Pool, sent: AccessList): Promise<Lowered> {
  // The checkout that read it can be older than this server.
  const later = checkAccessList(sent)
  const people = (await readAccessList(admin)).people
  const names = new Map((await admin.query<{ id: string; name: string }>('SELECT id, name FROM people UNION ALL SELECT id, name FROM agents UNION ALL SELECT id, name FROM teams')).rows.map((r) => [r.id, r.name]))
  const name = (id: string): string => names.get(id) || id
  const then = new Map(later.people.map((p) => [p.id, p]))
  const owner = people.find((p) => p.role === 'owner' && !p.removed)
  const out: Lowered = { removed: [], suspended: [], noSuspended: !!later.noSuspended, stillSuspended: [], purged: [], demoted: [], agents: [], teams: [], noTeams: !!later.noTeams, members: [], cut: [] }
  const administration = new PostgresAdministration(admin)
  for (const here of people) {
    const to = then.get(here.id)
    if (!to || here.role === 'owner') continue
    if (!owner) throw new Error('The restored database has no owner to repeat the later removals')
    if (to.removed && !here.removed) {
      await administration.removePerson(owner.id, here.id)
      out.removed.push(name(here.id))
    }
    if (to.purged && !here.purged) {
      await administration.purgePerson(owner.id, here.id)
      out.purged.push(name(here.id))
    }
    if (to.suspended && !here.suspended && !here.removed && !to.removed) {
      await administration.suspendPerson(owner.id, here.id)
      out.suspended.push(name(here.id))
    }
    if (here.suspended && !to.suspended && !to.removed && !later.noSuspended) out.stillSuspended.push(name(here.id))
    if (!to.removed && !here.removed && here.role === 'admin' && to.role === 'member') {
      await administration.setBaseRole(owner.id, here.id, 'member')
      out.demoted.push(name(here.id))
    }
  }
  await transaction(admin, async (c) => {
    await lockAdministration(c)
    const before = await readAccessList(c)
    const after = lesser(before, later)
    await cutAccess(c, before, after)
    // What is in the database now, read again, has nothing left that the later list lacks.
    const now = await readAccessList(c)
    if (!isDeepStrictEqual(lesser(now, later), now)) throw new Error('Not everything taken away after the backup could be taken away again')
    Object.assign(out, await lowered(c, before, now, later, name))
  })
  return out
}

async function cutAccess(c: PoolClient, before: AccessList, after: AccessList): Promise<void> {
  const at = Date.now()
  if (!isDeepStrictEqual(after.members, before.members)) await c.query('UPDATE member_permissions SET permissions = $1, updated_at = $2', [after.members, at])
  for (const [i, role] of after.roles.entries()) {
    if (!isDeepStrictEqual(role, before.roles[i])) await c.query('UPDATE roles SET permissions = $2, updated_at = $3 WHERE id = $1', [role.id, role.permissions, at])
  }
  for (const [i, p] of after.people.entries()) {
    if (isDeepStrictEqual(p, before.people[i])) continue
    await c.query('DELETE FROM person_roles WHERE person_id = $1 AND NOT role_id = ANY($2)', [p.id, p.roles])
    await c.query('UPDATE people SET access = $2 WHERE id = $1', [p.id, p.access === null ? null : JSON.stringify(p.access)])
  }
  for (const [i, f] of after.folders.entries()) {
    if (isDeepStrictEqual(f, before.folders[i])) continue
    await c.query('UPDATE document_folders SET own_access = $2, everyone = $3, needs_approval = $4 WHERE id = $1', [f.id, f.own, f.everyone, f.approval])
    if (!f.own) continue
    await c.query('DELETE FROM document_folder_access WHERE folder_id = $1 AND NOT person_id = ANY($2)', [f.id, Object.keys(f.people)])
    await c.query(
      `INSERT INTO document_folder_access (folder_id, person_id, level, granted_at) SELECT $1, key, value, $3 FROM jsonb_each_text($2::jsonb)
        ON CONFLICT (folder_id, person_id) DO UPDATE SET level = excluded.level`,
      [f.id, JSON.stringify(f.people), at]
    )
  }
  await c.query('DELETE FROM teams WHERE NOT id = ANY($1)', [after.teams.map((t) => t.id)])
  for (const t of after.teams) {
    if (isDeepStrictEqual(t, before.teams.find((b) => b.id === t.id))) continue
    await c.query('DELETE FROM team_people WHERE team_id = $1 AND NOT person_id = ANY($2)', [t.id, t.people])
    await c.query('UPDATE team_people SET manager = false WHERE team_id = $1 AND manager AND NOT person_id = ANY($2)', [t.id, t.managers])
    await c.query('DELETE FROM team_agents WHERE team_id = $1 AND NOT agent_id = ANY($2)', [t.id, t.agents])
    await c.query('DELETE FROM team_channels WHERE team_id = $1 AND NOT conversation_id = ANY($2)', [t.id, t.channels])
  }
  await c.query('UPDATE agents SET archived_at = $2, updated_at = $2 WHERE archived_at IS NULL AND NOT id = ANY($1)', [after.agents, at])
}

async function lowered(c: PoolClient, before: AccessList, after: AccessList, later: AccessList, name: (id: string) => string): Promise<Pick<Lowered, 'agents' | 'teams' | 'members' | 'cut'>> {
  const less = (a: string[], b: string[]): string[] => a.filter((x) => !b.includes(x))
  const folders = new Map((await c.query<{ id: string; parent_id: string | null; name: string }>('SELECT id, parent_id, name FROM document_folders WHERE team')).rows.map((f) => [f.id, f]))
  const path = (id: string): string => {
    const names: string[] = []
    for (let f = folders.get(id); f && names.length < folders.size; f = f.parent_id === null ? undefined : folders.get(f.parent_id)) names.unshift(f.name)
    return names.join('/')
  }
  const [had, has] = [folderLevels(before), folderLevels(after)]
  const channels = new Map((await c.query<{ id: string; name: string }>("SELECT id, name FROM conversations WHERE kind = 'channel' AND NOT closed AND NOT pair AND NOT archived")).rows.map((r) => [r.id, r.name]))
  // What there is to see now, of a list's own ids: a member without a selection sees all of it.
  const shown = (list: AccessList, id: string): string[] => {
    const only = seenBy(list, id)
    return [...after.agents.filter((x) => !only || only.agents.includes(x)), ...[...channels.keys()].filter((x) => !only || only.channels.includes(x))]
  }
  const cut = before.people.flatMap((p, i) => {
    // Admins see every folder and hold every permission, whatever these say.
    if (p.removed || p.role !== 'member') return []
    const permissions = less(permissionsOf(before, p.id), permissionsOf(after, p.id))
    const lost = {
      name: name(p.id),
      permissions,
      more: permissions.filter((x) => permissionsOf(later, p.id).includes(x)),
      sees: !isDeepStrictEqual(p.access, after.people[i]!.access) || !isDeepStrictEqual(seenBy(before, p.id), seenBy(after, p.id)),
      still: less(shown(before, p.id), shown(after, p.id)).filter((x) => shown(later, p.id).includes(x)).map((x) => channels.get(x) ?? name(x)),
      // A deleted team is said once, for everyone.
      teams: before.teams.flatMap((t) => {
        const now = after.teams.find((a) => a.id === t.id)
        if (!now || !t.people.includes(p.id)) return []
        const left = !now.people.includes(p.id)
        return left || (t.managers.includes(p.id) && !now.managers.includes(p.id)) ? [{ name: name(t.id), in: !left }] : []
      }),
      folders: before.folders.filter((f) => had(f.id, p.id) !== has(f.id, p.id)).map((f) => ({ path: path(f.id), now: has(f.id, p.id) === 'view' ? 'view' as const : null }))
    }
    return lost.permissions.length || lost.sees || lost.teams.length || lost.folders.length ? [lost] : []
  })
  return { agents: less(before.agents, after.agents).map(name), teams: less(before.teams.map((t) => t.id), after.teams.map((t) => t.id)).map(name), members: less(before.members, after.members), cut }
}
