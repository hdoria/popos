// Two disposable installations, with only fabricated content. Run with POSTGRES_PROOF=1.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration, shareAdministration } from '../src/core/postgres/administration'
import { presentPerson } from '../src/core/postgres/agents'
import { DOC_LIMITS } from '../src/core/postgres/documents-rules'
import { drizzleOn } from '../src/core/postgres/drizzle'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { transaction } from '../src/core/postgres/transaction'
import { addWikiFile, addWikiNote, PostgresWikiSources } from '../src/core/postgres/wiki-sources'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveWikiSources } from '../src/server/postgres-wiki-sources'
import type { DestinationRules } from '../src/shared/destinations'
import { ANY_DESTINATION } from '../src/shared/destinations'
import { L, setLang } from '../src/shared/lang'
import type { Method } from '../src/shared/rpc'
import type { WikiSource } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, startInstallation } from './helpers/postgres-proof'

const { owner, member } = FIXTURE
const file = { name: 'Ata.txt', data: Buffer.from('Reunião fictícia.\n').toString('base64') }

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('shared wiki sources on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let pool: Pool
  let sql: Pool
  let wiki: PostgresWikiSources
  let other: Pool
  let admin: PostgresAdministration

  async function joinTeam(name: string) {
    const { code } = await admin.createInvite(owner, { role: 'member' })
    const made = await new PostgresPeople(pool).join(code, name)
    if ('error' in made) throw new Error(made.error)
    return made.person.id
  }

  beforeAll(async () => {
    setLang('en')
    root = mkdtempSync(join(tmpdir(), 'pg-wiki-sources-'))
    await prepareProof(root)
    const [a, b] = loadProof(root) as [ProofInstallation, ProofInstallation]
    alpha = a
    pool = await startInstallation(a)
    other = await startInstallation(b)
    sql = new pg.Pool(connection(a, 'admin'))
    sql.on('error', () => undefined)
    wiki = new PostgresWikiSources(pool)
    admin = new PostgresAdministration(pool)
  }, 300_000)

  afterAll(async () => {
    await Promise.all([pool?.end(), sql?.end(), other?.end()])
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('shares sources with every present member, keeps bytes separate, and resolves stable links after reopening', async () => {
    const picked = await joinTeam('Conta Fictícia')
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [picked, { mode: 'picked', sectors: [], agents: [], channels: [] }])
    const note = await wiki.addNote(picked, { text: 'Acordos\n\nVersão 1.' }, 1)
    const original = await wiki.addFile(member, file, 2)
    expect(note).toMatchObject({ title: 'Acordos', kind: 'note', status: 'done', changes: 0, origin: {}, addedBy: picked, addedAt: 1 })
    expect(original).toMatchObject({ title: file.name, kind: 'file', status: 'done', changes: 0, origin: { original: expect.stringMatching(/Ata\.txt$/) }, addedBy: member })
    expect(original).not.toHaveProperty('data')
    expect(note).not.toHaveProperty('body')
    const reopened = await startInstallation(alpha)
    try {
      const again = new PostgresWikiSources(reopened)
      for (const who of [owner, picked, member]) {
        expect(await again.list(who)).toEqual([original, note])
        expect(await again.source(who, note.file)).toEqual({ ...note, text: '# Acordos\n\nAcordos\n\nVersão 1.\n' })
        expect(await again.source(who, original.id)).toEqual({ ...original, text: '# Ata.txt\n\nReunião fictícia.\n' })
        expect(await again.original(who, original.file)).toEqual(file)
        expect(await again.original(who, note.id)).toBeNull()
      }
      expect((await again.overview(owner)).sources).toBe(2)
      expect((await again.overview(owner)).pages).toEqual([])
    } finally {
      await reopened.end()
    }
    const beta = new PostgresWikiSources(other)
    expect(await beta.list(owner)).toEqual([])
    expect(await beta.original(member, original.id)).toBeNull()
  })

  it('saves public page text and its address as a team source, without a file or a model call', async () => {
    const methods = new Map<Method, PostgresMethod>()
    const events: unknown[] = []
    const urls: string[] = []
    const url = 'https://example.com/relatorio?a=1'
    const committed: Promise<number | null>[] = []
    serveWikiSources({
      onAccess: () => {},
      register: (m, fn) => void methods.set(m, fn),
      tell(event) {
        events.push(event)
        committed.push(sql.query('SELECT id FROM wiki_sources WHERE url = $1', [url]).then(q => q.rowCount))
      }
    }, pool, { readLink: async (address, _reach, _signal, who) => {
      expect(pool.totalCount - pool.idleCount).toBe(0)
      expect(who).toBe(member)
      urls.push(address)
      return { title: '  Equipe\n de teste ', text: ' Dados da página. ' }
    } })
    const post = (address: string) => methods.get('wikiAddLink')!({
      person: { id: member, role: 'member', name: 'Exemplo', about: '' }, params: { url: address }, now: 123
    })
    const link = await post('  ' + url + '#topo  ') as WikiSource
    expect(urls).toEqual([url])
    expect(events).toEqual([{ type: 'wiki' }])
    expect(await committed[0]).toBe(1)
    expect(link).toMatchObject({ kind: 'link', origin: { url }, status: 'done', changes: 0, title: 'Equipe de teste', addedBy: member })
    expect(link).not.toHaveProperty('url')
    expect(link).not.toHaveProperty('body')
    const again = new PostgresWikiSources(pool)
    expect(await again.list(owner)).toContainEqual(link)
    expect(await again.source(owner, link.file)).toEqual({ ...link, text: '# Equipe de teste\n\nDados da página.\n' })
    expect(await again.original(member, link.id)).toBeNull()
    expect(await new PostgresWikiSources(other).source(owner, link.id)).toBeNull()
    await expect(post('https://user:pass@example.com')).rejects.toBeInstanceOf(Refusal)
    expect(events).toHaveLength(1)
    expect(urls).toHaveLength(1)
    await expect(again.removeSource(member, link.id)).rejects.toBeInstanceOf(Refusal)
    expect(await again.removeSource(owner, link.id)).toBe(true)
  })

  it('checks the sender before a page request and again when the text arrives', async () => {
    const gone = await joinTeam('Saída Fictícia')
    const before = await wiki.list(owner)
    const seen: string[] = []
    const link = { url: 'https://example.com/pagina' }
    const store = new PostgresWikiSources(pool, { readLink: async url => {
      seen.push(url)
      await admin.removePerson(owner, gone)
      return { title: 'Fora', text: 'Nunca salvar.' }
    } })
    await expect(store.addLink(gone, link)).rejects.toBeInstanceOf(Refusal)
    await expect(store.addLink(gone, link)).rejects.toBeInstanceOf(Refusal)
    expect(seen).toEqual([link.url])
    expect(await wiki.list(owner)).toEqual(before)
  })

  it('keeps a second link reader available to another person and releases it after failure', async () => {
    let signal!: () => void
    const started = new Promise<void>(resolve => { signal = resolve })
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    let calls = 0
    const link = { url: 'https://example.com/article' }
    const store = new PostgresWikiSources(pool, { readLink: async () => {
      if (++calls === 1) { signal(); await wait }
      return undefined
    } })
    const reading = store.addLink(owner, link)
    await started
    try {
      await expect(store.addLink(owner, link)).rejects.toThrow(L('core.postgresWiki.linksBusy'))
      await expect(store.addLink(member, link)).rejects.toThrow(L('core.postgresWiki.pageUnreadable'))
    } finally {
      release()
      await expect(reading).rejects.toThrow(L('core.postgresWiki.pageUnreadable'))
    }
    await expect(store.addLink(owner, link)).rejects.toThrow(L('core.postgresWiki.pageUnreadable'))
    expect(calls).toBe(3)
  })

  it('hides page reader failures and rejects missing or blank text without saving a source', async () => {
    const before = await wiki.list(owner)
    const link = { url: 'https://example.com/' }
    for (const readLink of [async () => undefined, async () => ({ title: 'A', text: ' ' }), async () => { throw new Error('private detail') }]) {
      await expect(new PostgresWikiSources(pool, { readLink }).addLink(member, link)).rejects.toThrow(L('core.postgresWiki.pageUnreadable'))
    }
    const busy = new Refusal(L('core.postgresDocuments.readersBusy'))
    const store = new PostgresWikiSources(pool, { readLink: async () => { throw busy } })
    await expect(store.addLink(member, link)).rejects.toBe(busy)
    expect(await wiki.list(owner)).toEqual(before)
  })

  it('reads a page only from where the team allows, and keeps where it was stopped', async () => {
    const seen: (DestinationRules | undefined)[] = []
    const store = new PostgresWikiSources(pool, { readLink: async (_, reach) => {
      seen.push(await reach())
      return { blocked: 'other.example' }
    } })
    const link = { url: 'https://example.com/private-path?token=private-token' }
    const before = await wiki.list(owner)
    await sql.query(`INSERT INTO allowed_destinations (restricted, domains, revision) VALUES (true, '["example.com"]', 4)`)
    try {
      await expect(store.addLink(member, link)).rejects.toThrow(L('core.destinations.blocked', { place: 'other.example' }))
      // One already left out asks nothing of a reader, and so waits for none.
      await expect(store.addLink(member, { url: 'https://third.example/' })).rejects.toThrow(L('core.destinations.blocked', { place: 'third.example' }))
    } finally {
      await sql.query('DELETE FROM allowed_destinations')
    }
    await expect(store.addLink(member, link)).rejects.toBeInstanceOf(Refusal)
    expect(seen).toStrictEqual([{ restricted: true, domains: ['example.com'], revision: 4 }, ANY_DESTINATION])
    await expect(wiki.list(owner)).resolves.toStrictEqual(before)
    const { rows } = await sql.query("SELECT person_id AS who, target, detail::json AS detail FROM activity WHERE kind = 'destination.refused' ORDER BY activity.detail")
    const refused = { who: member, target: 'wiki', detail: { destination: 'other.example' } }
    expect(rows).toStrictEqual([refused, refused, { ...refused, detail: { destination: 'third.example' } }])
  })

  it('rechecks roles when saving the instructions and removing a file, keeping pages and their history', async () => {
    const manager = await joinTeam('Gestão Fictícia')
    await admin.setBaseRole(owner, manager, 'admin')
    const baseline = await wiki.schema(member)
    expect(baseline).toBe(L('core.postgresWiki.instructions'))
    expect(baseline).not.toBe('core.postgresWiki.instructions')
    expect(await wiki.saveSchema(manager, 'Regras.\n')).toBe(true)
    expect(await wiki.schema(member)).toBe('Regras.\n')
    expect(await new PostgresWikiSources(other).schema(owner)).toBe(baseline)
    const source = await wiki.addFile(manager, file)
    await wiki.save(member, { title: 'Com fonte', body: `[[${source.file}]]` })
    await admin.setBaseRole(owner, manager, 'member')
    await expect(wiki.saveSchema(manager, 'Substituir')).rejects.toBeInstanceOf(Refusal)
    await expect(wiki.removeSource(manager, source.id)).rejects.toBeInstanceOf(Refusal)
    expect(await wiki.original(owner, source.id)).toEqual(file)
    expect(await wiki.saveSchema(owner, '')).toBe(true)
    expect(await wiki.schema(member)).toBe('')
    expect(await wiki.removeSource(owner, source.file)).toBe(true)
    expect(await wiki.source(member, source.file)).toBeNull()
    expect(await wiki.original(member, source.id)).toBeNull()
    expect((await wiki.page(member, 'Com fonte'))?.body).toContain(source.file)
    expect(await wiki.history(member, 'Com fonte')).toHaveLength(1)
  })

  it('rechecks presence after extraction, even if the uploader was removed while the reader ran', async () => {
    const gone = await joinTeam('Pessoa Removida')
    const note = await wiki.addNote(gone, { text: 'Antes da saída.' })
    const before = await wiki.list(owner)
    const delayed = new PostgresWikiSources(pool, { extract: async () => {
      await admin.removePerson(owner, gone)
      return 'Nunca gravar.'
    } })
    await expect(delayed.addFile(gone, { name: 'ata.pdf', data: Buffer.from('%PDF-').toString('base64') })).rejects.toBeInstanceOf(Refusal)
    for (const read of [() => wiki.list(gone), () => wiki.source(gone, note.id), () => wiki.original(gone, note.id), () => wiki.schema(gone)]) {
      await expect(read()).rejects.toBeInstanceOf(Refusal)
    }
    expect(await wiki.list(owner)).toEqual(before)
  })

  it('rolls back the note and file shared by another operation along with that operation', async () => {
    const before = await wiki.list(member)
    await expect(transaction(pool, async (c) => {
      await shareAdministration(c)
      const person = (await presentPerson(c, member))!
      const db = drizzleOn(c)
      await addWikiNote(db, person, { text: 'Nota provisória.' }, 4)
      await addWikiFile(db, person, { name: 'Exemplo.txt', data: Buffer.from('Texto'), text: 'Texto' }, 5)
      throw new Error('cancel this write')
    })).rejects.toThrow('cancel this write')
    expect(await wiki.list(member)).toEqual(before)
  })

  it('broadcasts only committed mutations, including no event on a failed deletion or repeated save', async () => {
    const methods = new Map<Method, PostgresMethod>()
    const events: unknown[] = []
    const committed: Promise<number>[] = []
    serveWikiSources({
      onAccess: () => {},
      register: (m, action) => void methods.set(m, action),
      tell(event, to) {
        events.push([event, to])
        committed.push(sql.query('SELECT count(*)::int AS n FROM wiki_sources').then((q) => q.rows[0].n))
      }
    }, pool)
    // A stale role on the page cannot grant access.
    const call = (id: string, method: Method, params: unknown) => methods.get(method)!({ person: { id, role: 'owner', name: id, about: '' }, params, now: 500 })
    const before = (await wiki.list(member)).length
    const source = await call(member, 'wikiAddFile', file) as WikiSource
    expect(await committed[0]).toBe(before + 1)
    await expect(call(member, 'wikiRemoveSource', { id: source.id })).rejects.toBeInstanceOf(Refusal)
    await expect(call(member, 'wikiSaveSchema', { text: 'Inválido.' })).rejects.toBeInstanceOf(Refusal)
    await sql.query("ALTER TABLE activity ADD CONSTRAINT fail_deletion CHECK (kind <> 'wiki.source_removed') NOT VALID")
    try {
      await expect(call(owner, 'wikiRemoveSource', { id: source.id })).rejects.toThrow()
      expect(await call(member, 'wikiOpenOriginal', { id: source.id })).toEqual(file)
    } finally {
      await sql.query('ALTER TABLE activity DROP CONSTRAINT fail_deletion')
    }
    expect(events).toHaveLength(1)
    await call(owner, 'wikiRemoveSource', { id: source.id })
    expect(await committed[1]).toBe(before)
    await call(owner, 'wikiRemoveSource', { id: source.id })
    await call(owner, 'wikiSaveSchema', { text: 'Orientações.' })
    await call(owner, 'wikiSaveSchema', { text: 'Orientações.' })
    expect(await call(member, 'wikiSchema', {})).toBe('Orientações.')
    expect(events).toEqual(Array(3).fill([{ type: 'wiki' }, undefined]))
    await Promise.all(committed)
  })

  it('serializes concurrent uploads at the source limit and never reuses a deleted link', async () => {
    const beta = new PostgresWikiSources(other)
    await other.query(`INSERT INTO wiki_sources (id, file, title, kind, body, added_at, added_by)
      SELECT 'source-' || n, 'fontes/' || n, 'Título', 'note', 'Corpo', n, $1 FROM generate_series(1, $2::int) n`, [owner, DOC_LIMITS.teamFiles - 1])
    const add = (actor: string) => beta.addNote(actor, { text: 'Mesma contribuição.' }, 20_000)
    const results = await Promise.allSettled([add(member), add(owner)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((r) => r.status === 'rejected')?.reason).toBeInstanceOf(Refusal)
    const rows = await beta.list(owner)
    expect(rows).toHaveLength(100)
    const first = rows[0]!
    expect(await beta.removeSource(owner, first.id)).toBe(true)
    expect((await add(owner)).file).not.toBe(first.file)
    expect(await beta.source(member, first.file)).toBeNull()
  })
})
