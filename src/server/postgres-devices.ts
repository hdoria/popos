// A signed-in person's own devices on PostgreSQL (docs/postgres-devices.md): myDevices and removeDevice, answered
// from PostgresDevices (src/core/postgres/devices.ts) for the person the sign-in found and nobody else, whatever the
// params say. The page's own device is the one its key is (the server says it to PostgresChatPages.handle), so the list
// marks it `current`.
//
// Once a removal committed, that device's open lines (its event stream included) end: the answer to the page that asked
// goes out first, even down the very line that ends, as the SQLite core does. Its key opens nothing from the commit on,
// and the server refuses the key if the page tries to reconnect.
import type { Pool } from 'pg'
import { PostgresDevices } from '../core/postgres/devices'
import { Refusal } from '../core/postgres/refusal'
import { L } from '../shared/lang'
import { limitError, paramsError } from '../shared/rpc-shapes'
import type { Params } from '../shared/rpc'
import type { PostgresChatPages } from './postgres-chat'

export function serveDevices(pages: Pick<PostgresChatPages, 'register' | 'closeDevice'>, pool: Pool): PostgresDevices {
  const devices = new PostgresDevices(pool)
  const checked = <M extends 'myDevices' | 'removeDevice'>(method: M, params: unknown): Params<M> => {
    const wrong = paramsError(method, params) ?? limitError(method, params)
    if (wrong) throw new Refusal(wrong)
    return (params ?? {}) as Params<M>
  }

  pages.register('myDevices', async ({ person, params, device }) => {
    checked('myDevices', params)
    return devices.list(person.id, device)
  })
  // Someone else's device, or one already gone, reads the same: nothing says whether it exists.
  pages.register('removeDevice', async ({ person, params, device, now }) => {
    const { id } = checked('removeDevice', params)
    if (!(await devices.remove(person.id, id, now, device))) throw new Refusal(L('core.index.thatDeviceWasAlreadyDisconnected'))
    pages.closeDevice(person.id, id)
  })
  return devices
}
