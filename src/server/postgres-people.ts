// People, custom roles, invites and each person's theme, as a signed-in page asks for them on PostgreSQL (#34). Each
// call goes to PostgresAdministration (src/core/postgres/administration.ts) with the id the sign-in found, never a
// role or a permission the page sends: the store reads whoever acts again in its transaction and decides there. Once
// a change committed, the pages it touches hear of it: everyone's people list (which tells each page to read its
// access again), the invites when they changed, and a removed person's pages close at once.
//
// What a person reads of others follows src/shared/people-view.ts: names and base roles for everyone, roles and
// permissions only for whoever oversees people or roles. A theme is the person's own, merged into their preferences
// without touching the rest, and so are their name and what they do (setMyName): everyone's list hears the name, their
// own pages their settings, which carry it. The installation's name stays the brand's, whoever renames themselves.
// A picture is the person's own too (setMyPicture). Other pages hear only the updated picture. So are their devices
// (myDevices, removeDevice: src/server/postgres-devices.ts), whose lines end when one is disconnected.
import type { Pool } from 'pg'
import { type Effects, PostgresAdministration } from '../core/postgres/administration'
import { Refusal } from '../core/postgres/refusal'
import { type AccessView, AdministrationRefusal, type RefusalCode } from '../shared/administration'
import { L } from '../shared/lang'
import { isTheme } from '../shared/people-view'
import { isPersonPictureContent } from '../shared/person-picture'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { Method, Params, Result } from '../shared/rpc'
import type { Person } from '../shared/types'
import type { PostgresChatPages } from './postgres-chat'
import { serveDevices } from './postgres-devices'

// What a page reads when the store turned a change down, in the installation's language.
const REFUSED: Record<RefusalCode, () => string> = {
  'not-allowed': () => L('server.postgresPeople.youDontHavePermission'),
  'owner-only': () => L('server.postgresPeople.onlyTheOwnerCanDoThat'),
  self: () => L('server.postgresPeople.noOneChangesTheirOwnAccess'),
  'owner-target': () => L('server.postgresPeople.theOwnersAccessDoesntChange'),
  'not-found': () => L('server.postgresPeople.thatNoLongerExists'),
  invalid: () => L('server.postgresPeople.thatRequestIsNotValid'),
  'name-taken': () => L('server.postgresPeople.thatNameIsTaken'),
  'name-long': () => L('server.postgresPeople.thatNameIsTooLong'),
  limit: () => L('server.postgresPeople.thereAreTooManyAlready'),
  changed: () => L('server.postgresPeople.thatChangedWhileYouWereEditing')
}

type Answer<M extends Method> = (person: Person, params: Params<M>, now: number) => Promise<Result<M>>

export function servePeople(pages: PostgresChatPages, pool: Pool): void {
  const admin = new PostgresAdministration(pool)
  serveDevices(pages, pool)

  const on = <M extends Method>(method: M, answer: Answer<M>): void =>
    pages.register(method, async ({ person, params, now }) => {
      const wrong = paramsError(method, params) ?? limitError(method, params)
      if (wrong) throw new Refusal(wrong)
      try {
        return await answer(person, (params ?? {}) as Params<M>, now)
      } catch (error) {
        if (error instanceof AdministrationRefusal) {
          if (method === 'leave' && error.code === 'owner-target') throw new Refusal(L('core.people.ownerCantLeaveTheirOwnTucano'))
          if (method === 'purgePerson' && error.code === 'not-found') throw new Refusal(L('core.people.onlyARemovedPersonsDataCan'))
          throw new Refusal(REFUSED[error.code]())
        }
        throw error
      }
    })

  // After the commit: a removed person's pages end, every page reads its people (and so its access) again, and the
  // invites when any was made, taken back or renewed.
  const after = (effects: Effects, { invites, leaving }: { invites?: boolean; leaving?: boolean } = {}): void => {
    if (effects.reopenFor) pages.reopenPerson(effects.reopenFor)
    for (const notice of effects.notices) if (notice.type === 'person-removed') pages.closePerson(notice.id, leaving)
    void pages.peopleChanged()
    for (const id of effects.changedChannels ?? []) {
      // The removal already committed. A failed refresh is recovered by the next opening.
      void pages.chat.refreshChannel(id, effects.keeperMessages?.[id]).catch(() => {})
    }
    if (invites || effects.invitesRevoked.length) pages.tell({ type: 'invites', ...(effects.summaryFloor ? { summaryFloor: effects.summaryFloor } : {}) })
  }

  const accessOf = async (person: Person): Promise<AccessView> => (await admin.access(person.id)) ?? refuse('not-allowed')

  on('myAccess', (person) => accessOf(person))
  // One snapshot: the reader's access and what it filters are the same version (PostgresAdministration.peopleAndRoles).
  on('peopleAndRoles', (person) => admin.peopleAndRoles(person.id))
  on('openInvites', (person, _p, now) => admin.invites(person.id, now))
  on('invitePerson', async (person, p, now) => {
    const { id, code, expiresAt, ...effects } = await admin.createInvite(person.id, { role: p.role, ...(p.name ? { name: p.name } : {}), ...(p.about ? { about: p.about } : {}), ...(p.access !== undefined ? { access: p.access } : {}) }, now)
    after(effects, { invites: true })
    return { id, code, expiresAt }
  })
  on('revokeInvite', async (person, p, now) => after(await admin.revokeInvite(person.id, p.id, now), { invites: true }))
  on('renewInvite', async (person, p, now) => {
    const { id, code, expiresAt, ...effects } = await admin.renewInvite(person.id, p.id, now)
    after(effects, { invites: true })
    return { id, code, expiresAt }
  })
  // A change to a role names the role as the page read it: one changed since is refused, never written over.
  on('saveRole', async (person, p, now) => {
    if (p.id && (p.wasName === undefined || p.wasPermissions === undefined)) refuse('invalid')
    const { role, ...effects } = p.id
      ? await admin.updateRole(person.id, p.id, { name: p.name, permissions: p.permissions, seen: { name: p.wasName!, permissions: p.wasPermissions! } }, now)
      : await admin.createRole(person.id, { name: p.name, permissions: p.permissions }, now)
    after(effects)
    return role
  })
  on('deleteRole', async (person, p, now) => after(await admin.deleteRole(person.id, p.id, now)))
  // What is given and taken away, applied under the administration's lock to what holds now.
  on('setPersonAccess', async (person, p, now) => {
    if (!p.wasAccess) return refuse('invalid')
    after(await admin.setPersonAccess(person.id, p.id, p.access, now, p.wasAccess))
  })
  on('setPersonRoles', async (person, p, now) => after(await admin.changePersonRoles(person.id, p.id, { add: p.add, remove: p.remove }, now)))
  on('setMemberPermissions', async (person, p, now) => after(await admin.changeMemberPermissions(person.id, { add: p.add, remove: p.remove }, now)))
  on('setRole', async (person, p, now) => after(await admin.setBaseRole(person.id, p.id, p.role, now)))
  on('leave', async (person, _p, now) => after(await admin.leave(person.id, now), { leaving: true }))
  on('purgePerson', async (person, p, now) => after(await admin.purgePerson(person.id, p.id, now)))
  on('removePerson', async (person, p, now) => after(await admin.removePerson(person.id, p.id, now)))

  // A person's settings, as a write of their row returned them: each write counts up `themeRev` under the row's lock
  // (a theme's here, a name's in renameSelf), so writes of one person are numbered in the order they committed, and
  // their pages never hear an older write's settings after a newer one's, however late its answer comes back.
  const sent = new Map<string, number>()
  const settingsOf = (personId: string, row: { name: string; prefs: Record<string, unknown> }): void => {
    const rev = Number(row.prefs['themeRev'])
    if (rev <= (sent.get(personId) ?? 0)) return
    sent.set(personId, rev)
    pages.sendSettings(personId, row)
  }

  // My own name and, when sent, what I do: never anyone else's (renamePerson is for that), by the id the sign-in
  // found. Everyone hears the people again once it committed, and my pages my settings.
  on('setMyName', async (person, p, now) => {
    const { name, prefs, ...effects } = await admin.renameSelf(person.id, { name: p.name, ...(p.about !== undefined ? { about: p.about } : {}) }, now)
    after(effects)
    settingsOf(person.id, { name, prefs })
  })

  // My own picture, or none to take it off: never anyone else's, by the id the sign-in found. A picture that isn't a
  // small inline PNG, JPEG or WebP of what it says is refused in the words SQLite's core uses; once it committed,
  // update that one picture without changing anyone's access.
  on('setMyPicture', async (person, p) => {
    const picture = p.picture?.trim() || null
    if (picture !== null && !isPersonPictureContent(picture)) throw new Refusal(L('core.index.thatImageWontDoUseAPngJpeg'))
    await admin.setOwnPicture(person.id, picture)
    await pages.pictureChanged(person.id)
  })

  // Merged into the person's preferences in one statement: their language, view and the rest stay as they are. No
  // lock beyond the person's own row.
  on('setMyTheme', async (person, p) => {
    if (!isTheme(p.theme)) refuse('invalid')
    const { rows } = await pool.query<{ name: string; prefs: Record<string, unknown> }>(
      `UPDATE people SET prefs = prefs || jsonb_build_object('theme', $2::text, 'themeRev',
         CASE WHEN jsonb_typeof(prefs->'themeRev') = 'number' THEN (prefs->>'themeRev')::bigint ELSE 0 END + 1)
       WHERE id = $1 AND removed_at IS NULL RETURNING name, prefs`,
      [person.id, p.theme]
    )
    settingsOf(person.id, rows[0] ?? refuse('not-allowed'))
  })
}

function refuse(code: RefusalCode): never {
  throw new Refusal(REFUSED[code]())
}
