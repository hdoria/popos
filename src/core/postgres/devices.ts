// A person's own devices on PostgreSQL (docs/postgres-devices.md): the browsers, phones and apps signed in with a
// key of theirs (person_keys), as the SQLite core lists them (myDevices) and lets their person disconnect one
// (removeDevice). Each one is only its person's: listed to them alone, taken out only by them, and someone else's id
// reads as one already gone, so nothing tells whether it exists.
//
// A device is named by an id made from its key's hash (deviceIdOf), never by the hash or the key: the page sees
// neither, and the id opens nothing. Disconnecting one is one transaction: its key leaves person_keys and its hash
// goes to revoked_keys, so from the commit on the key opens nothing and its browser reads "signed out"
// (PostgresPeople.removedKey), not a guess. Whoever serves the pages ends that device's open lines after the commit
// (src/server/postgres-devices.ts).
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import type { Device } from '../../shared/types'
import { hashSecret } from '../people-rules'
import { forgetBrowsers } from './known-browsers'
import { transaction } from './transaction'

const KEY = /^p_[\w-]{43}$/
const DEVICE = /^d_[\w-]{43}$/

// The id a device goes by, from its key's hash: stable, the same on every server of the installation, and no way back
// to the hash or the key.
export const deviceIdFromHash = (hash: string): string => `d_${createHash('sha256').update(`tucano.device\0${hash}`).digest('base64url')}`

// The device a signed-in request came from, by the key it carries (the `tucano` cookie), or undefined for anything
// that isn't a person's key.
export const deviceIdOf = (key: unknown): string | undefined => (typeof key === 'string' && KEY.test(key) ? deviceIdFromHash(hashSecret(key)) : undefined)

export const isDeviceId = (id: unknown): id is string => typeof id === 'string' && DEVICE.test(id)

interface KeyRow {
  hash: string
  label: string | null
  created_at: string
  last_seen: string | null
}

export class PostgresDevices {
  constructor(private readonly pool: Pool) {}

  // This person's own devices, newest first, while they have access (anyone removed has none). `current`: the device
  // the asking page signed in with.
  async list(personId: string, current?: string): Promise<Device[]> {
    const { rows } = await this.pool.query<KeyRow>(
      `SELECT k.hash, k.label, k.created_at, k.last_seen FROM person_keys k JOIN people p ON p.id = k.person_id
        WHERE k.person_id = $1 AND p.active ORDER BY k.created_at DESC, k.hash`,
      [personId]
    )
    return rows.map((r) => {
      const id = deviceIdFromHash(r.hash)
      return { id, label: r.label ?? '', createdAt: Number(r.created_at), ...(r.last_seen !== null ? { seenAt: Number(r.last_seen) } : {}), ...(current !== undefined && id === current ? { current: true } : {}) }
    })
  }

  // One of this person's own devices signs out: false when it is no device of theirs now (already disconnected, or
  // someone else's). The person is held while their key goes, so a removal of the person waits for it.
  // Taken out by another device (`by`), one stops being a browser that counts apart when it asks for a code; one that
  // signs itself out still does (known-browsers.ts).
  async remove(personId: string, id: unknown, now = Date.now(), by?: string): Promise<boolean> {
    if (!isDeviceId(id)) return false
    return transaction(this.pool, async (c) => {
      const held = await c.query('SELECT 1 FROM people WHERE id = $1 AND active FOR SHARE', [personId])
      if (!held.rows.length) return false
      const { rows } = await c.query<{ hash: string }>('SELECT hash FROM person_keys WHERE person_id = $1 ORDER BY hash FOR UPDATE', [personId])
      const hash = rows.find((r) => deviceIdFromHash(r.hash) === id)?.hash
      if (hash === undefined) return false
      await c.query('INSERT INTO revoked_keys (hash, person_id, revoked_at) VALUES ($1, $2, $3) ON CONFLICT (hash) DO NOTHING', [hash, personId, now])
      await c.query('DELETE FROM person_keys WHERE hash = $1 AND person_id = $2', [hash, personId])
      if (id !== by) {
        await forgetBrowsers(c, personId, hash)
      }
      return true
    })
  }
}
