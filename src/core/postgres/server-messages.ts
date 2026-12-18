// The web server's questions about people (src/server/index.ts), answered from PostgreSQL with the replies
// the server already reads from the SQLite core (src/core/index.ts): the person a key opens, what an
// invite's page shows, and a join. The requests and replies are the server's as they are; nothing here is
// wired into the web server, which runs on SQLite. A question this module doesn't answer gets no reply. A
// failure of the database rejects: a server hearing nothing says so on the page.
import type { InviteInfo, Person } from '../../shared/types'
import type { PostgresPeople } from './people'

export type CoreReply =
  | { type: 'auth-result'; id: string; person?: Person; removed?: true }
  | { type: 'invite-info-result'; id: string; data: InviteInfo }
  | { type: 'join-result'; id: string; data: { key?: string; person?: Person; error?: string } }

export async function answerServer(people: PostgresPeople, r: Record<string, unknown>, now = Date.now()): Promise<CoreReply | undefined> {
  const id = typeof r['id'] === 'string' ? r['id'] : ''
  switch (r['type']) {
    case 'auth': {
      const person = await people.authenticate(r['key'], now)
      return { type: 'auth-result', id, ...(person ? { person } : (await people.removedKey(r['key'])) ? { removed: true as const } : {}) }
    }
    case 'invite-info':
      return { type: 'invite-info-result', id, data: await people.inviteInfo(r['code'], now) }
    case 'join': {
      const out = await people.join(r['code'], r['name'], now, { about: r['about'], lang: r['lang'] })
      return { type: 'join-result', id, data: 'person' in out ? { person: out.person, key: out.key } : out }
    }
    default:
      return undefined
  }
}
