// The caller is always the signed-in reader. Filters can narrow the rows,
// never select another person's view of the workspace.
import type { Pool } from 'pg'
import { PostgresReports } from '../core/postgres/operations-reports'
import { Refusal } from '../core/postgres/refusal'
import type { Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { PostgresChatPages } from './postgres-chat'

type Method = 'report' | 'usage' | 'executions' | 'executionSteps'

function checked<M extends Method>(method: M, params: unknown): Params<M> {
  const wrong = paramsError(method, params) ?? limitError(method, params)
  if (wrong) throw new Refusal(wrong)
  return (params ?? {}) as Params<M>
}

export function serveReports(pages: Pick<PostgresChatPages, 'register'>, pool: Pool): void {
  const reports = new PostgresReports(pool)
  pages.register('report', ({ person, params, now }) => reports.report(person.id, checked('report', params), now))
  pages.register('usage', ({ person, params, now }) => {
    checked('usage', params)
    return reports.usage(person.id, now)
  })
  pages.register('executions', ({ person, params, now }) => reports.executions(person.id, checked('executions', params), now))
  pages.register('executionSteps', ({ person, params }) => reports.executionSteps(person.id, checked('executionSteps', params)))
}
