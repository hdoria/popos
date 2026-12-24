// Real transactions and a simulated provider. Nothing leaves the disposable installation.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import type { AgentService, ReplyOutcome, ReplyRequest } from '../src/core/postgres/openai-responses'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresWikiChanges } from '../src/core/postgres/wiki-changes'
import { PostgresWikiCuration } from '../src/core/postgres/wiki-curation'
import { PostgresWikiSources } from '../src/core/postgres/wiki-sources'
import { AGENT_LIMITS } from '../src/shared/agents'
import type { WikiSource } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const { owner, member } = FIXTURE
const title = 'Pauta'
const text = 'Discussão fictícia sobre prazos.'
const markdown = '## Decisões\n\n- Entrega em março.'
const answer: ReplyOutcome = { ok: true, text: markdown, cut: false }

function fake(result: ReplyOutcome = answer, wait?: Promise<void>) {
  const requests: ReplyRequest[] = []
  const service: AgentService = {
    model: 'fake',
    async reply(request) {
      requests.push(request)
      if (requests.length === 1) await wait
      return result
    }
  }
  return { service, requests }
}

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('curating an explicit wiki source on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let sql: Pool
  let admin: PostgresAdministration
  let sources: PostgresWikiSources
  let changes: PostgresWikiChanges
  let source: WikiSource

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-wiki-curation-'))
    await prepareProof(root)
    const installation = loadProof(root)[0]!
    pool = await startInstallation(installation)
    sql = new pg.Pool(connection(installation, 'admin'))
    sql.on('error', () => undefined)
    admin = new PostgresAdministration(pool)
    sources = new PostgresWikiSources(pool)
    changes = new PostgresWikiChanges(pool)
  }, 300_000)

  beforeEach(async () => {
    await sql.query('TRUNCATE wiki_changes, wiki_sources, wiki_versions, wiki_pages, wiki_instructions')
    source = await sources.addNote(member, { title, text })
  })

  afterAll(async () => {
    await Promise.all([pool?.end(), sql?.end()])
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  // Observe the actual dispatch, then wait for the server to release the connection on
  // which it checked access. The provider's response is still pending at this point.
  async function whileWaiting(actor: string, during: (curator: PostgresWikiCuration) => Promise<void>) {
    let release!: () => void
    const { service, requests } = fake(answer, new Promise<void>((resolve) => { release = resolve }))
    const curator = new PostgresWikiCuration(pool, service)
    const completed = Promise.allSettled([curator.generate(actor, source.id)])
    try {
      await expect.poll(() => requests.length).toBe(1)
      await expect.poll(() => pool.totalCount - pool.idleCount).toBe(0)
      await during(curator)
      expect(requests).toHaveLength(1)
    } finally {
      release()
      await completed
    }
    return (await completed)[0]
  }

  it('sends only the requested source and writing instructions, leaving the page for a human decision', async () => {
    const rules = 'Destaque os responsáveis por etapa.'
    await sources.saveSchema(owner, rules)
    await sources.addNote(member, { title: 'Outra', text: 'Conteúdo de outra fonte' })
    await changes.save(member, { title: 'Outra página', body: 'Conteúdo de outra página' })
    const { service, requests } = fake()
    const curator = new PostgresWikiCuration(pool, service)
    await expect(curator.generate(member, source.id)).rejects.toBeInstanceOf(Refusal)
    await expect(curator.generate(owner, 'absent')).rejects.toBeInstanceOf(Refusal)
    expect(requests).toEqual([])
    await curator.generate(owner, source.id)
    const [request] = requests
    expect(request!.tools ?? []).toEqual([])
    expect(request!.reads ?? []).toEqual([])
    expect(request!.instructions).toContain(rules)
    expect(request!.instructions).not.toContain(text)
    expect(request!.input).toEqual([{ role: 'user', text }])
    expect(request!.maxOutputTokens).toBe(AGENT_LIMITS.outputTokens)
    expect(request!.waits).toBeTypeOf('function')
    const sent = JSON.stringify(request)
    expect(sent).not.toMatch(/Conteúdo de outra|Alpha board notes|Welcome to Alpha/)
    expect(await changes.page(member, title)).toBeNull()
    const pending = await changes.changes(member, 'pending')
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ source: { id: source.id, file: source.file, title }, ops: [{ op: 'create', page: title }] })
    const proposal = pending[0]!.ops[0]!.text!
    expect(proposal).toContain(markdown)
    expect(proposal).toContain(`[[${source.file}]]`)
    await expect(curator.generate(owner, source.id)).rejects.toBeInstanceOf(Refusal)
    await expect(curator.redo(owner, pending[0]!.id)).rejects.toBeInstanceOf(Refusal)
    expect(requests).toHaveLength(1)
    expect((await sources.source(member, source.id))?.changes).toBe(1)
    expect((await changes.applyChange(owner, pending[0]!.id)).value.state).toBe('applied')
    expect((await changes.page(member, title))?.body).toContain(markdown)
  })

  it('never sends original file bytes to the service', async () => {
    const raw = '%PDF-1.5 private original bytes for the test'
    const data = Buffer.from(raw).toString('base64')
    const files = new PostgresWikiSources(pool, { extract: async () => 'Trecho extraído do arquivo' })
    const file = await files.addFile(member, { name: 'Pauta.pdf', data })
    const { service, requests } = fake()
    await new PostgresWikiCuration(pool, service).generate(owner, file.id)
    const sent = JSON.stringify(requests)
    expect(sent).toContain('Trecho extraído do arquivo')
    expect(sent).not.toContain(raw)
    expect(sent).not.toContain(data)
    expect(requests[0]!.input.flatMap((turn) => turn.files ?? [])).toEqual([])
  })

  it('makes no changes when offline or when the service returns a failure, no text or a partial answer', async () => {
    await expect(new PostgresWikiCuration(pool).generate(owner, source.id)).rejects.toBeInstanceOf(Refusal)
    const failures: ReplyOutcome[] = [
      { ok: false, reason: 'timeout' },
      { ok: true, text: '   ', cut: false },
      { ok: true, text: markdown, cut: true },
      { ok: true, text: '---\nkind: unchecked\n---\nBody', cut: false },
      { ok: true, text: 'x'.repeat(AGENT_LIMITS.answer + 1), cut: false },
      { ok: true, text: markdown, cut: false, calls: [{ name: 'wiki_read', arguments: '{}' }] }
    ]
    for (const result of failures) {
      const { service, requests } = fake(result)
      await expect(new PostgresWikiCuration(pool, service).generate(owner, source.id)).rejects.toBeInstanceOf(Refusal)
      expect(requests).toHaveLength(1)
    }
    expect(await changes.changes(owner)).toEqual([])
    expect(await changes.page(owner, title)).toBeNull()
  })

  it('rejects a second request from the same person, even for a different source', async () => {
    const another = await sources.addNote(owner, { title: 'Outra pauta', text: 'Outro assunto' })
    const { code } = await admin.createInvite(owner, { role: 'admin' })
    const joined = await new PostgresPeople(pool).join(code, 'Fictícia Paralela')
    if ('error' in joined) throw new Error(joined.error)
    const result = await whileWaiting(owner, async (curator) => {
      await expect(curator.generate(owner, another.id)).rejects.toBeInstanceOf(Refusal)
      await expect(curator.generate(joined.person.id, source.id)).rejects.toBeInstanceOf(Refusal)
    })
    expect(result.status).toBe('fulfilled')
    expect(await changes.changes(member)).toMatchObject([{ state: 'pending', source: { id: source.id } }])
  })

  it.each(['page', 'instructions', 'source', 'removed', 'demoted'])('discards a late result after a change to %s', async (what) => {
    const { code } = await admin.createInvite(owner, { role: 'admin' })
    const joined = await new PostgresPeople(pool).join(code, `Fictícia ${what}`)
    if ('error' in joined) throw new Error(joined.error)
    const actor = joined.person.id
    const result = await whileWaiting(actor, async () => {
      if (what === 'page') await changes.save(member, { title, body: 'Escrito durante a geração' })
      if (what === 'instructions') await sources.saveSchema(owner, 'Orientações substituídas.')
      if (what === 'source') await sources.removeSource(owner, source.id)
      if (what === 'removed') await admin.removePerson(owner, actor)
      if (what === 'demoted') await admin.setBaseRole(owner, actor, 'member')
    })
    expect(result).toMatchObject({ status: 'rejected', reason: expect.any(Refusal) })
    expect(await changes.changes(owner)).toEqual([])
    expect((await changes.page(owner, title))?.body).toBe(what === 'page' ? 'Escrito durante a geração\n' : undefined)
  })

  it('rebuilds a conflicting creation as an append against the current page, replacing the conflict only on success', async () => {
    const { service, requests } = fake()
    const curator = new PostgresWikiCuration(pool, service)
    await curator.generate(owner, source.id)
    const original = (await changes.changes(owner, 'pending'))[0]!
    const existing = 'Texto escrito pela equipe antes da decisão.'
    await changes.save(member, { title, body: existing })
    expect((await changes.applyChange(owner, original.id)).value.state).toBe('conflict')
    await expect(curator.redo(member, original.id)).rejects.toBeInstanceOf(Refusal)
    expect(requests).toHaveLength(1)
    const cut = fake({ ok: true, cut: true, text: 'Parcial' })
    await expect(new PostgresWikiCuration(pool, cut.service).redo(owner, original.id)).rejects.toBeInstanceOf(Refusal)
    expect((await changes.change(owner, original.id))?.state).toBe('conflict')
    expect(await curator.redo(owner, original.id)).toBe(1)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1])).toContain(text)
    expect(JSON.stringify(requests[1])).not.toContain(existing)
    expect((await changes.change(owner, original.id))?.state).toBe('refused')
    const pending = await changes.changes(member, 'pending')
    expect(pending).toMatchObject([{ source: original.source, ops: [{ op: 'append', page: title }] }])
    expect((await changes.page(member, title))?.body).toBe(existing + '\n')
    const current = pending[0]!
    expect(current.id).not.toBe(original.id)
    expect(current.ops[0]!.text).toContain(`[[${source.file}]]`)
    expect((await changes.applyChange(owner, current.id)).value.state).toBe('applied')
    const body = (await changes.page(member, title))!.body
    expect(body).toContain(existing)
    expect(body).toContain(markdown)
  })
})
