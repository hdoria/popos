// The signed-in reader comes from the server. personId in the activity filter is only the actor to look for.
import type { Pool } from 'pg'
import { Refusal } from '../core/postgres/refusal'
import { PostgresTeamHistory } from '../core/postgres/team-history'
import { L } from '../shared/lang'
import type { Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { PostgresChatPages } from './postgres-chat'

export function serveTeamHistory(pages: Pick<PostgresChatPages, 'register'>, pool: Pool): void {
  const history = new PostgresTeamHistory(pool)
  pages.register('activity', async ({ person, params }) => {
    const wrong = paramsError('activity', params) ?? limitError('activity', params)
    if (wrong) throw new Refusal(wrong)
    const filter = (params ?? {}) as Params<'activity'>
    const { before, beforeId, kind, personId } = filter
    if ((before != null && (!Number.isSafeInteger(before) || before < 0)) ||
        (beforeId != null && (before == null || !beforeId.trim())) ||
        [personId, kind, beforeId].some((v) => v && (v.length > 128 || v.includes('\0')))) {
      throw new Refusal(L('server.postgresPeople.thatRequestIsNotValid'))
    }
    return history.activity(person.id, filter)
  })
  pages.register('removedPeople', async ({ person, params, now }) => {
    const wrong = paramsError('removedPeople', params)
    if (wrong) throw new Refusal(wrong)
    return history.removedPeople(person.id, now, (params as Params<'removedPeople'>)?.includeUnpurged)
  })
}
