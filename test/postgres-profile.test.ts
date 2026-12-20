// A person's own name and what they do on PostgreSQL (setMyName), as the server answers a signed-in page: only the
// person the sign-in found is renamed, under the same name rules as a join, which takes turns with it; everyone's
// people list and the person's own settings hear of it once it committed, in the order the writes committed; and the
// installation keeps its own name, whoever renames themselves. These tests start real PostgreSQL servers in Docker, so
// they run only with POSTGRES_PROOF=1, as the PostgreSQL proof workflow does.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { agentChat } from '../src/core/postgres/agent-chat'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { servePeople } from '../src/server/postgres-people'
import type { PostgresChatPages, PostgresMethod } from '../src/server/postgres-chat'
import { AdministrationRefusal, type RefusalCode } from '../src/shared/administration'
import type { Person } from '../src/shared/types'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

async function refused(p: Promise<unknown>): Promise<RefusalCode> {
  try {
    await p
  } catch (error) {
    if (error instanceof AdministrationRefusal) return error.code
    throw error
  }
  throw new Error('it was not refused')
}

// What the pages heard, in order: the server's side of the chat, without a page.
interface Heard {
  people: number
  settings: { person: string; name: string; prefs: Record<string, unknown> }[]
}

describe.skipIf(!PROOF)('my own name and what I do on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let agents: ReturnType<typeof agentChat>['agents']
  let people: PostgresPeople
  let admin: PostgresAdministration
  const methods = new Map<string, PostgresMethod>()
  const heard: Heard = { people: 0, settings: [] }
  let n = 0

  // Someone new, come in through an invite the owner made.
  const newcomer = async (name = `Pessoa ${++n}`): Promise<Person> => {
    const { code } = await admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await people.join(code, name)
    if ('error' in out) throw new Error(out.error)
    return out.person
  }
  // A call as a signed-in page makes it: the person is whoever the sign-in found, whatever the params say.
  const as = (person: Person, method: string, params: unknown, now = Date.now()): Promise<unknown> => methods.get(method)!({ person, params, now })
  const row = async (id: string): Promise<{ name: string; about: string; prefs: Record<string, unknown> }> =>
    (await pool.query<{ name: string; about: string; prefs: Record<string, unknown> }>('SELECT name, about, prefs FROM people WHERE id = $1', [id])).rows[0]!

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-profile-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    const [alpha] = loadProof(root) as [ProofInstallation]
    pool = await startInstallation(alpha)
    agents = agentChat(pool, { revocations: revocationsOf(alpha), deliver: () => undefined }).agents
    people = new PostgresPeople(pool)
    admin = new PostgresAdministration(pool)
    const pages = {
      register: (method: string, answer: PostgresMethod) => void methods.set(method, answer),
      peopleChanged: async () => void heard.people++,
      sendSettings: (person: string, r: { name: string; prefs: Record<string, unknown> | null }) => void heard.settings.push({ person, name: r.name, prefs: r.prefs ?? {} }),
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

  it('keeps names and mentions distinct when people and agents change together', async () => {
    const person = await newcomer('Bela Ramos')
    const agent = await agents.create(FIXTURE.owner, { name: 'Céu', handle: 'nuvem' })
    for (const name of ['Ceu', 'Nuvem']) {
      expect(await refused(admin.renameSelf(person.id, { name }))).toBe('name-taken')
    }
    const { code } = await admin.createInvite(FIXTURE.owner, { role: 'member' })
    expect(await people.join(code, 'Nuvem')).toHaveProperty('error')
    expect(await people.join(code, 'Luna Ramos')).toHaveProperty('person')
    await expect(agents.create(FIXTURE.owner, { name: 'Bela Ramos', handle: 'other' })).rejects.toMatchObject({ code: 'name-taken' })
    await expect(agents.update(FIXTURE.owner, agent.id, { handle: 'bela' })).rejects.toMatchObject({ code: 'name-taken' })
    await expect(agents.update(FIXTURE.owner, agent.id, { handle: 'belaramos' })).rejects.toMatchObject({ code: 'name-taken' })
    const race = await Promise.allSettled([
      admin.renameSelf(person.id, { name: 'Violeta' }),
      agents.update(FIXTURE.owner, agent.id, { handle: 'violeta' })
    ])
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(race.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'name-taken' } })
  })

  it('renames only the signed-in person, with what they do, and tells the people and their own pages after the commit', async () => {
    const ana = await newcomer()
    const bia = await newcomer()
    await pool.query(`UPDATE people SET prefs = prefs || '{"language":"en","theme":"dark"}' WHERE id = $1`, [ana.id])
    const before = { ...heard, settings: heard.settings.length }

    await as(ana, 'setMyName', { name: '  Ana   Clara ', about: '  Vendas e contratos  ' })
    const now = await row(ana.id)
    expect(now).toMatchObject({ name: 'Ana Clara', about: 'Vendas e contratos' })
    // Her other preferences stay; the settings count goes up with the name.
    expect(now.prefs).toMatchObject({ language: 'en', theme: 'dark', themeRev: 1 })
    expect((await row(bia.id)).name).toBe(bia.name)
    expect(heard.people).toBe(before.people + 1)
    expect(heard.settings.slice(before.settings)).toEqual([{ person: ana.id, name: 'Ana Clara', prefs: now.prefs }])

    // Without `about`, what she does stays as it was; an empty one clears it.
    await as(ana, 'setMyName', { name: 'Ana Clara Lima' })
    expect(await row(ana.id)).toMatchObject({ name: 'Ana Clara Lima', about: 'Vendas e contratos' })
    await as(ana, 'setMyName', { name: 'Ana Clara Lima', about: '' })
    expect((await row(ana.id)).about).toBe('')
    expect((await row(ana.id)).prefs['themeRev']).toBe(3)

    // Recorded as her own change of name, never for what she does alone.
    const { rows } = await pool.query<{ person_id: string; target: string }>("SELECT person_id, target FROM activity WHERE kind = 'person.renamed' AND target = $1", [ana.id])
    expect(rows).toEqual([
      { person_id: ana.id, target: ana.id },
      { person_id: ana.id, target: ana.id }
    ])
  }, 60_000)

  it('the owner renaming themselves changes their name only, never the installation’s', async () => {
    const owner = (await people.person(FIXTURE.owner))!
    const others = await people.people()
    await as(owner, 'setMyName', { name: 'Dona Ficticia' })
    expect((await people.person(FIXTURE.owner))!.name).toBe('Dona Ficticia')
    expect((await people.people()).filter((p) => p.id !== FIXTURE.owner)).toEqual(others.filter((p) => p.id !== FIXTURE.owner))
    // What their pages hear is their name and preferences; the installation's name is the server's own (postgresSettings).
    expect(Object.keys(heard.settings.at(-1)!).sort()).toEqual(['name', 'person', 'prefs'])
    expect(heard.settings.at(-1)).toMatchObject({ person: FIXTURE.owner, name: 'Dona Ficticia' })
    await as(owner, 'setMyName', { name: owner.name })
  }, 60_000)

  it('keeps the name rules: someone else’s, a removed person’s, empty or too long is refused; their own in other letters is fine', async () => {
    const caio = await newcomer('Caio Prado')
    const duda = await newcomer('Duda Reis')
    expect(await refused(admin.renameSelf(caio.id, { name: 'duda reis' }))).toBe('name-taken')
    expect(await refused(admin.renameSelf(caio.id, { name: 'Duda.Reis' }))).toBe('name-taken') // the same @handle
    expect(await refused(admin.renameSelf(caio.id, { name: '   ' }))).toBe('invalid')
    expect(await refused(admin.renameSelf(caio.id, { name: 'x'.repeat(61) }))).toBe('name-long')
    await admin.renameSelf(caio.id, { name: 'CAIO PRADO' })
    expect((await row(caio.id)).name).toBe('CAIO PRADO')

    // Someone removed keeps their name, and renames no one any more.
    await admin.removePerson(FIXTURE.owner, duda.id)
    expect(await refused(admin.renameSelf(caio.id, { name: 'Duda Reis' }))).toBe('name-taken')
    expect(await refused(admin.renameSelf(duda.id, { name: 'Duda Outra' }))).toBe('not-allowed')
    expect((await row(duda.id)).name).toBe('Duda Reis')

    // Through the server, a page's params are checked before anything is read, and refusals are said in words.
    await expect(as(caio, 'setMyName', { name: 42 })).rejects.toBeInstanceOf(Refusal)
    await expect(as(caio, 'setMyName', { name: 'Caio', about: 'x'.repeat(501) })).rejects.toBeInstanceOf(Refusal)
    await expect(as(caio, 'setMyName', { name: 'duda reis' })).rejects.toBeInstanceOf(Refusal)
    expect((await row(caio.id)).name).toBe('CAIO PRADO')
  }, 60_000)

  it('two people asking for one name at once, or a rename and a join, leave it to only one of them', async () => {
    for (let round = 0; round < 5; round++) {
      const [eva, fabi] = [await newcomer(), await newcomer()]
      const wanted = `Nome Disputado ${round}`
      const out = await Promise.allSettled([admin.renameSelf(eva.id, { name: wanted }), admin.renameSelf(fabi.id, { name: wanted })])
      expect(out.filter((o) => o.status === 'fulfilled')).toHaveLength(1)

      const gil = await newcomer()
      const joining = `Nome Novo ${round}`
      const { code } = await admin.createInvite(FIXTURE.owner, { role: 'member' })
      const [renamed, joined] = await Promise.allSettled([admin.renameSelf(gil.id, { name: joining }), people.join(code, joining)])
      const joinedOk = joined.status === 'fulfilled' && !('error' in joined.value)
      expect(Number(renamed.status === 'fulfilled') + Number(joinedOk)).toBe(1)
      const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM people WHERE lower(name) = lower($1)', [joining])
      expect(rows[0]!.n).toBe(1)
    }
  }, 120_000)

  it('a person’s pages hear their settings in the order the writes committed, names and themes alike', async () => {
    const hana = await newcomer()
    const start = heard.settings.length
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => (i % 2 ? as(hana, 'setMyTheme', { theme: i % 4 === 1 ? 'dark' : 'light' }) : as(hana, 'setMyName', { name: `Hana ${i}` })))
    )
    const mine = heard.settings.slice(start).filter((s) => s.person === hana.id)
    const revs = mine.map((s) => Number(s.prefs['themeRev']))
    expect(revs).toEqual([...revs].sort((a, b) => a - b))
    expect(new Set(revs).size).toBe(revs.length)
    // The last they heard is the row as it is now.
    const last = mine.at(-1)!
    const now = await row(hana.id)
    expect({ name: last.name, rev: last.prefs['themeRev'], theme: last.prefs['theme'] }).toEqual({ name: now.name, rev: now.prefs['themeRev'], theme: now.prefs['theme'] })
  }, 60_000)
})
