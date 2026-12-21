// A person's own picture on PostgreSQL (setMyPicture), as the server answers a signed-in page: only the person the
// sign-in found sets or takes off theirs; only a small inline PNG, JPEG or WebP whose bytes are what it says is kept
// (never an address, an SVG, or text under an image's name); a removed person sets nothing; and everyone's people
// list hears of it only once it committed. The first block needs no database. The second starts real PostgreSQL
// servers in Docker, so it runs only with POSTGRES_PROOF=1, as the PostgreSQL proof workflow does. Made-up people.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { servePeople } from '../src/server/postgres-people'
import type { PostgresChatPages, PostgresMethod } from '../src/server/postgres-chat'
import { L } from '../src/shared/lang'
import { isPersonPicture, isPersonPictureContent } from '../src/shared/person-picture'
import type { Person } from '../src/shared/types'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

// A 1×1 WebP, as the app sends one after shrinking a photo; a PNG's and a JPEG's first bytes.
const WEBP = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
const PNG = 'data:image/png;base64,iVBORw0KGgo='
const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ=='
const b64 = (s: string): string => Buffer.from(s).toString('base64')
// What passes the shape alone but is not what it says.
const WRONG = [
  `data:image/png;base64,${b64('<svg onload="alert(1)"/>')}`, // text named a PNG
  'data:image/png;base64,/9j/4AAQSkZJRgABAQ==', // a JPEG named a PNG
  `data:image/webp;base64,${b64('RIFF\0\0\0\0AVI LIST')}`, // RIFF, but not a WebP
  'data:image/jpeg;base64,iVBORw0KGgo' // not whole base64
]

describe('what a person picture may be', () => {
  it('requires a small inline image, never a remote address or an SVG', () => {
    expect(isPersonPicture(WEBP)).toBe(true)
    expect(isPersonPicture(PNG)).toBe(true)
    expect(isPersonPicture('https://example.com/me.png')).toBe(false)
    expect(isPersonPicture('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false)
    expect(isPersonPicture(`data:image/webp;base64,${'A'.repeat(40_001)}`)).toBe(false)
    expect(isPersonPicture('')).toBe(false)
  })

  it('is an inline PNG, JPEG or WebP whose bytes are what it says', () => {
    for (const ok of [WEBP, PNG, JPEG]) expect(isPersonPictureContent(ok)).toBe(true)
    for (const no of [...WRONG, 'https://example.com/me.png', 'data:image/svg+xml;base64,PHN2Zz4=', `data:image/webp;base64,${'A'.repeat(40_001)}`, '', null, 7]) expect(isPersonPictureContent(no)).toBe(false)
  })
})

describe.skipIf(!PROOF)('my own picture on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let people: PostgresPeople
  let admin: PostgresAdministration
  const methods = new Map<string, PostgresMethod>()
  const heard: Person[] = []
  let n = 0

  const newcomer = async (): Promise<Person> => {
    const { code } = await admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await people.join(code, `Pessoa Foto ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person
  }
  const as = (person: Person, params: unknown): Promise<unknown> => methods.get('setMyPicture')!({ person, params, now: Date.now() })
  const pictureOf = async (id: string): Promise<string | null> => (await pool.query<{ picture: string | null }>('SELECT picture FROM people WHERE id = $1', [id])).rows[0]!.picture

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-picture-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    const [alpha] = loadProof(root) as [ProofInstallation]
    pool = await startInstallation(alpha)
    people = new PostgresPeople(pool)
    admin = new PostgresAdministration(pool)
    const pages = {
      register: (method: string, answer: PostgresMethod) => void methods.set(method, answer),
      // At notification time another person must already see the committed change.
      pictureChanged: async (id: string) => {
        const owner = await people.snapshot({ id: FIXTURE.owner })
        const changed = owner.people.find(p => p.id === id)
        if (!changed) throw new Error('The changed person is missing from the owner’s roster')
        heard.push(changed)
      },
      sendSettings: () => undefined,
      tell: () => undefined,
      closePerson: () => undefined
    }
    servePeople(pages as unknown as PostgresChatPages, pool)
  }, 300_000)

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('sets and takes off only the signed-in person’s picture, and the people hear it after the commit', async () => {
    const ana = await newcomer()
    const bia = await newcomer()
    const before = heard.length
    const audited = async (): Promise<number> => Number((await pool.query<{ n: string }>('SELECT count(*) AS n FROM activity')).rows[0]!.n)
    const entries = await audited()
    // Whatever the params name, the picture is the signed-in person's.
    await as(ana, { picture: `  ${WEBP} `, id: bia.id })
    expect(await pictureOf(ana.id)).toBe(WEBP)
    expect(await pictureOf(bia.id)).toBeNull()
    expect(heard).toHaveLength(before + 1)
    expect(heard.at(-1)).toMatchObject({ id: ana.id, picture: WEBP })
    await as(ana, { picture: JPEG })
    expect(await pictureOf(ana.id)).toBe(JPEG)
    // None, or an empty one, takes it off.
    await as(ana, {})
    expect(await pictureOf(ana.id)).toBeNull()
    expect(heard.at(-1)?.id).toBe(ana.id)
    expect(heard.at(-1)).not.toHaveProperty('picture')
    await as(bia, { picture: PNG })
    await as(bia, { picture: '   ' })
    expect(await pictureOf(bia.id)).toBeNull()
    expect(heard).toHaveLength(before + 5)
    expect(heard.slice(before).map(p => [p.id, p.picture])).toEqual([
      [ana.id, WEBP], [ana.id, JPEG], [ana.id, undefined], [bia.id, PNG], [bia.id, undefined]
    ])
    // Never audited: a picture says nothing of who may do what.
    expect(await audited()).toBe(entries)
  }, 60_000)

  it('refuses what is not a small inline image of what it says, writing and telling nothing', async () => {
    const caio = await newcomer()
    await as(caio, { picture: PNG })
    const before = heard.length
    expect(L('core.index.thatImageWontDoUseAPngJpeg')).toMatch(/imagem|image/i)
    for (const picture of [...WRONG, 'https://example.com/me.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'http://192.168.0.1/me.png']) {
      await expect(as(caio, { picture })).rejects.toThrow(new Refusal(L('core.index.thatImageWontDoUseAPngJpeg')).message)
    }
    // Over the size, and not a string: refused by the method's shape before anything is read.
    await expect(as(caio, { picture: `data:image/webp;base64,${'A'.repeat(40_004)}` })).rejects.toBeInstanceOf(Refusal)
    await expect(as(caio, { picture: 7 })).rejects.toBeInstanceOf(Refusal)
    // The store keeps its own rule, whoever calls it.
    await expect(admin.setOwnPicture(caio.id, WRONG[0]!)).rejects.toMatchObject({ code: 'invalid' })
    expect(await pictureOf(caio.id)).toBe(PNG)
    expect(heard).toHaveLength(before)
  }, 60_000)

  it('a removed person sets no picture', async () => {
    const duda = await newcomer()
    await admin.removePerson(FIXTURE.owner, duda.id)
    const before = heard.length
    await expect(as(duda, { picture: WEBP })).rejects.toBeInstanceOf(Refusal)
    expect(await pictureOf(duda.id)).toBeNull()
    expect(heard).toHaveLength(before)
  }, 60_000)

  it('the database keeps no picture over the cap, nor an empty one', async () => {
    const eva = await newcomer()
    await expect(pool.query('UPDATE people SET picture = $2 WHERE id = $1', [eva.id, 'x'.repeat(40_001)])).rejects.toThrow()
    await expect(pool.query("UPDATE people SET picture = '' WHERE id = $1", [eva.id])).rejects.toThrow()
  }, 60_000)
})
