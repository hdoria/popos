// A person's to-dos on the board (Quadro), as a signed-in page calls them on PostgreSQL (src/core/postgres/tasks.ts):
// `tasks`, `saveTask`, `removeTask` and `startTask`, registered on the chat's pages. The params are checked at the door as on
// SQLite; whose list it is and which agents may be picked are decided in the database, from the signed-in person's
// id alone. After a change commits, that person's own pages hear `tasks` and read their list again; no one else's do,
// and a refusal, or a removal that changed nothing, tells no page anything.
import type { Pool } from 'pg'
import { Refusal } from '../core/postgres/refusal'
import { PostgresTasks } from '../core/postgres/tasks'
import type { Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { PostgresChatPages } from './postgres-chat'

export function serveTasks(pages: Pick<PostgresChatPages, 'register' | 'tell' | 'chat'>, pool: Pool): PostgresTasks {
  const list = new PostgresTasks(pool)
  const changed = (personId: string): void => pages.tell({ type: 'tasks', for: personId }, personId)
  pages.register('tasks', async ({ person }) => list.list(person.id))
  pages.register('saveTask', async ({ person, params, now }) => {
    checked('saveTask', params)
    const saved = await list.save(person.id, (params as Params<'saveTask'>).task, now)
    changed(person.id)
    return saved
  })
  pages.register('removeTask', async ({ person, params }) => {
    checked('removeTask', params)
    if (await list.remove(person.id, (params as Params<'removeTask'>).id)) changed(person.id)
  })
  pages.register('startTask', async ({ person, params, now }) => {
    checked('startTask', params)
    return pages.chat.startTask(person, (params as Params<'startTask'>).id, now)
  })
  return list
}

function checked(method: 'saveTask' | 'removeTask' | 'startTask', params: unknown): void {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
}
