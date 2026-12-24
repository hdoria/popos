// People, custom roles, invites and each person's display preferences, as a signed-in page asks for them on PostgreSQL (#34). Each
// call goes to PostgresAdministration (src/core/postgres/administration.ts) with the id the sign-in found, never a
// role or a permission the page sends: the store reads whoever acts again in its transaction and decides there. Once
// a change committed, the pages it touches hear of it: everyone's people list (which tells each page to read its
// access again), the invites when they changed, and a removed person's pages close at once.
//
// What a person reads of others follows src/shared/people-view.ts: names and base roles for everyone, roles and
// permissions only for whoever oversees people or roles. Display choices are the person's own, merged into their preferences
// without touching the rest, and so are their name and what they do (setMyName): everyone's list hears the name, their
// own pages their settings, which carry it. The installation's name stays the brand's, whoever renames themselves.
// A picture is the person's own too (setMyPicture). Other pages hear only the updated picture. So are their devices
// (myDevices, removeDevice: src/server/postgres-devices.ts), whose lines end when one is disconnected.
import type { Pool } from 'pg'
import { type Effects, PostgresAdministration } from '../core/postgres/administration'
import type { PostgresAiAccounts } from '../core/postgres/ai-accounts'
import { endArrival } from '../core/postgres/arrival'
import { firstSetup, putOffFirstSetup } from '../core/postgres/first-setup'
import type { InviteEmails } from '../core/postgres/invite-email'
import { Refusal } from '../core/postgres/refusal'
import { PostgresTeams } from '../core/postgres/teams'
import { type AccessView, AdministrationRefusal, type RefusalCode } from '../shared/administration'
import { L, LANGS } from '../shared/lang'
import { isPersonalFold, isTheme } from '../shared/people-view'
import { isSkin } from '../shared/skins'
import { isPersonPictureContent } from '../shared/person-picture'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { Method, Params, Result } from '../shared/rpc'
import type { PairingLink } from '../shared/servers'
import type { Person } from '../shared/types'
import type { PostgresChatPages } from './postgres-chat'
import { serveDevices } from './postgres-devices'

// What a page reads when the store turned a change down, in the installation's language.
export const REFUSED: Record<RefusalCode, () => string> = {
  'not-allowed': () => L('server.postgresPeople.youDontHavePermission'),
  'owner-only': () => L('server.postgresPeople.onlyTheOwnerCanDoThat'),
  self: () => L('server.postgresPeople.noOneChangesTheirOwnAccess'),
  'owner-target': () => L('server.postgresPeople.theOwnersAccessDoesntChange'),
  'not-found': () => L('server.postgresPeople.thatNoLongerExists'),
  invalid: () => L('server.postgresPeople.thatRequestIsNotValid'),
  'name-taken': () => L('server.postgresPeople.thatNameIsTaken'),
  'name-long': () => L('server.postgresPeople.thatNameIsTooLong'),
  'email-invalid': () => L('core.people.invalidEmail'),
  'email-taken': () => L('core.people.emailTaken'),
  limit: () => L('server.postgresPeople.thereAreTooManyAlready'),
  changed: () => L('server.postgresPeople.thatChangedWhileYouWereEditing')
}

// A day, as for the links that let people back in after a restore.
const REACTIVATION_MINUTES = 24 * 60

type Answer<M extends Method> = (person: Person, params: Params<M>, now: number) => Promise<Result<M>>

// `pairing`: makes a one-time link that signs a device in as this person, good for so many minutes. Without it no
// account can be opened again, so none is suspended. `subscriptions`: hear of every change to someone's access, with
// the accounts that went with them (PostgresAiAccounts.follow). `emails`: sends an invite to the email it was made for.
export function servePeople(
  pages: PostgresChatPages,
  pool: Pool,
  pairing?: (personId: string, minutes: number, by: string) => PairingLink,
  subscriptions?: Pick<PostgresAiAccounts, 'follow'>,
  emails?: InviteEmails
): void {
  const admin = new PostgresAdministration(pool, emails)
  const teams = new PostgresTeams(pool)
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
          throw new Refusal(REFUSED[error.code](), error.code)
        }
        throw error
      }
    })

  // After the commit: a removed person's pages end, every page reads its people (and so its access) again, and the
  // invites when any was made, taken back or renewed.
  const after = (effects: Effects, { invites, leaving }: { invites?: boolean; leaving?: boolean } = {}): void => {
    if (effects.reopenFor) pages.reopenPerson(effects.reopenFor)
    for (const id of effects.reopen ?? []) pages.reopenPerson(id)
    if (effects.stopped) for (const { id } of effects.notices) pages.suspendPerson(id, effects.stopped)
    else for (const notice of effects.notices) if (notice.type === 'person-removed') pages.closePerson(notice.id, leaving)
    if (effects.routinesOff) {
      pages.tell({ type: 'routines_changed' })
    }
    void subscriptions?.follow(effects.accounts)
    void pages.peopleChanged()
    for (const id of effects.changedChannels ?? []) {
      // The removal already committed. A failed refresh is recovered by the next opening.
      void pages.chat.refreshChannel(id, effects.keeperMessages?.[id]).catch(() => {})
    }
    if (invites === true) {
      emails?.kick()
    }
    if (invites || effects.invitesRevoked.length) pages.tell({ type: 'invites', ...(effects.summaryFloor ? { summaryFloor: effects.summaryFloor } : {}) })
  }

  const accessOf = async (person: Person): Promise<AccessView> => (await admin.access(person.id)) ?? refuse('not-allowed')

  // Kept for a page from before the lists carried it, open while the server is updated.
  on('myAccess', (person) => accessOf(person))
  // One snapshot: the reader's access, sent with it, and what it filters are the same version
  // (PostgresAdministration.peopleAndRoles).
  on('peopleAndRoles', (person) => admin.peopleAndRoles(person.id))
  on('openInvites', (person, _p, now) => admin.invites(person.id, now))
  on('invitePerson', async (person, p, now) => {
    const { id, code, expiresAt, mail, ...effects } = await admin.createInvite(person.id, { role: p.role, ...(p.name ? { name: p.name } : {}), ...(p.about ? { about: p.about } : {}), ...(p.email === undefined ? {} : { email: p.email }), ...(p.access !== undefined ? { access: p.access } : {}), ...(p.teams === undefined ? {} : { teams: p.teams }) }, now)
    after(effects, { invites: true })
    return { id, code, expiresAt, ...(mail ? { mail } : {}) }
  })
  on('revokeInvite', async (person, p, now) => after(await admin.revokeInvite(person.id, p.id, now), { invites: true }))
  on('renewInvite', async (person, p, now) => {
    const { id, code, expiresAt, mail, ...effects } = await admin.renewInvite(person.id, p.id, now)
    after(effects, { invites: true })
    return { id, code, expiresAt, ...(mail ? { mail } : {}) }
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
  on('teams', (person) => teams.teams(person.id))
  on('effectiveAccess', (person, p) => teams.effectiveAccess(person.id, p.personId))
  on('teamLosses', (person, { id, ...only }) => teams.losses(person.id, id, only))
  on('saveTeam', async (person, p, now) => {
    if (p.id && p.wasName === undefined) refuse('invalid')
    const { team, ...effects } = p.id ? await teams.renameTeam(person.id, p.id, { name: p.name, seen: p.wasName! }, now) : await teams.createTeam(person.id, { name: p.name }, now)
    after(effects)
    return team
  })
  on('deleteTeam', async (person, p, now) => after(await teams.deleteTeam(person.id, p.id, now)))
  on('setTeamPeople', async (person, p, now) => after(await teams.setPeople(person.id, p.id, { add: p.add, remove: p.remove }, now)))
  on('setTeamManagers', async (person, p, now) => after(await teams.setManagers(person.id, p.id, { add: p.add, remove: p.remove }, now)))
  on('setTeamGrants', async (person, p, now) => after(await teams.setGrants(person.id, p.id, { agents: { add: p.addAgents, remove: p.removeAgents }, channels: { add: p.addChannels, remove: p.removeChannels } }, now)))
  on('setRole', async (person, p, now) => after(await admin.setBaseRole(person.id, p.id, p.role, now)))
  on('leave', async (person, _p, now) => after(await admin.leave(person.id, now), { leaving: true }))
  on('purgePerson', async (person, p, now) => after(await admin.purgePerson(person.id, p.id, now)))
  on('removePerson', async (person, p, now) => after(await admin.removePerson(person.id, p.id, now)))

  if (pairing) {
    on('suspendPerson', async (person, p, now) => after(await admin.suspendPerson(person.id, p.id, now)))
    // No old key opens the account, so whoever reactivates it hands the person this link.
    on('reactivatePerson', async (person, p, now) => {
      const effects = await admin.reactivatePerson(person.id, p.id, now)
      pages.welcomeBack(p.id)
      after(effects)
      return pairing(p.id, REACTIVATION_MINUTES, person.id)
    })
  }

  // A person's settings, as a write of their row returned them: each write counts up `themeRev` under the row's lock
  // (display settings here, a name in renameSelf), so writes of one person are numbered in the order they committed, and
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

  let pictureRevision = 0
  on('setWorkspacePicture', async (person, p) => {
    const picture = p.picture ?? null
    if (picture !== null && !isPersonPictureContent(picture)) throw new Refusal(L('core.index.thatImageWontDoUseAPngJpeg'))
    const revision = await admin.setWorkspacePicture(person.id, picture)
    if (revision <= pictureRevision) return
    pictureRevision = revision
    pages.tell({ type: 'workspace_picture', picture })
  })

  // Derive the change from the locked row, never a tab's copy of the full settings.
  // Setting a mark twice is harmless. Concurrent changes to other sections survive.
  const saveDisplay = async (id: string, change: Params<'setMyTheme'> | Params<'setMySkin'> | Params<'setMyLanguage'> | Params<'setMyFold'> | { typingHidden: boolean }): Promise<void> => {
    const mark = 'key' in change
    const patch = mark
      ? `jsonb_build_object('folded',
           (CASE WHEN jsonb_typeof(prefs->'folded') = 'array' THEN prefs->'folded' ELSE '[]'::jsonb END - $2::text)
           || CASE WHEN $3::boolean THEN jsonb_build_array($2::text) ELSE '[]'::jsonb END)`
      : '$2::jsonb'
    const { rows } = await pool.query<{ name: string; prefs: Record<string, unknown> }>(
      `UPDATE people SET prefs = prefs || ${patch} || jsonb_build_object('themeRev',
         CASE WHEN jsonb_typeof(prefs->'themeRev') = 'number' THEN (prefs->>'themeRev')::bigint ELSE 0 END + 1)
       WHERE id = $1 AND active RETURNING name, prefs`,
      mark ? [id, change.key, change.marked] : [id, change]
    )
    settingsOf(id, rows[0] ?? refuse('not-allowed'))
  }

  on('setMyTheme', async (person, { theme }) => {
    if (!isTheme(theme)) refuse('invalid')
    await saveDisplay(person.id, { theme })
  })
  on('setMySkin', async (person, { skin }) => {
    if (!isSkin(skin)) {
      refuse('invalid')
    }
    await saveDisplay(person.id, { skin })
  })
  on('setMyLanguage', async (person, { language }) => {
    if (!LANGS.includes(language)) refuse('invalid')
    await saveDisplay(person.id, { language })
  })
  on('setMyFold', async (person, { key, marked }) => {
    if (!isPersonalFold(key)) refuse('invalid')
    await saveDisplay(person.id, { key, marked })
  })
  on('setMyTyping', async (person, { hidden }) => {
    await saveDisplay(person.id, { typingHidden: hidden })
  })

  // What a new installation still lacks, for its owner (src/shared/first-setup.ts).
  on('firstSetup', async (person) => await firstSetup(pool, person.id, pages.replies.service() === 'available'))
  on('putOffFirstSetup', async (person, { later }) => {
    await putOffFirstSetup(pool, person.id, later)
  })
  // What receives someone an invite brought (src/shared/arrival.ts).
  on('arrival', async (person) => await pages.replies.arrival(person.id))
  on('endArrival', async (person) => {
    await endArrival(pool, person.id)
  })
}

function refuse(code: RefusalCode): never {
  throw new Refusal(REFUSED[code]())
}
