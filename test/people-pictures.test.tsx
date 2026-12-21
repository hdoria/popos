// The installation's own picture is still a local setting. Profile pictures and
// the two ways of showing them are covered in postgres-profile-picture*.test.*.
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Db } from '../src/core/db'
import type { Settings } from '../src/shared/types'
import { bootCore } from './helpers/core'

const PIC = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='

it("a server's picture is set by whoever looks after it, never by a member, and only as a safe image", async () => {
  const core = await bootCore()
  const owner = core.connect()
  const db = new Db(join(core.dataDir, 'tucano.db'))
  try {
    db.addPerson({ id: 'bia', name: 'Bia', role: 'member', about: '' })
  } finally {
    db.close()
  }
  const member = core.connect('bia')
  await owner.call('updateSettings', { patch: { workspacePicture: PIC } })
  expect((await owner.call<{ settings: Settings }>('snapshot')).settings.workspacePicture).toBe(PIC)
  await expect(member.call('updateSettings', { patch: { workspacePicture: PIC } })).rejects.toThrow()
  await expect(owner.call('updateSettings', { patch: { workspacePicture: 'http://192.168.0.1/logo.png' } })).rejects.toThrow(/imagem|image/i)
  await owner.call('updateSettings', { patch: { workspacePicture: null } })
  expect((await owner.call<{ settings: Settings }>('snapshot')).settings.workspacePicture ?? undefined).toBeUndefined()
}, process.platform === 'win32' ? 60_000 : 30_000)
