import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { DocumentQuestions } from '../src/core/postgres/document-questions'
import { PostgresDocuments } from '../src/core/postgres/documents'
import type { AgentService, ReplyRequest } from '../src/core/postgres/openai-responses'
import { Refusal } from '../src/core/postgres/refusal'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { noAccess, type Doc } from '../src/shared/docs'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const { owner, member } = FIXTURE
const data = (text: string) => Buffer.from(text).toString('base64')
const question = { q: 'transit', consent: true }
const answer = { ok: true as const, text: JSON.stringify({ achou: true, resposta: 'Midday [1]' }), cut: false }

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('document questions on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let docs: PostgresDocuments
  let shared: Doc

  const add = (folderId: string, name: string, text: string, who: string = owner) =>
    docs.add(who, { folderId, name, data: data(text) })
  const replace = (doc: Doc, text: string) => docs.addVersion(owner, {
    id: doc.id, expectedVersion: doc.version, folderId: doc.folderId, name: doc.name, data: data(text)
  })
  const simulate = (reply: AgentService['reply'] = async () => answer) => {
    const calls: ReplyRequest[] = []
    const store = new DocumentQuestions(pool, { model: 'fake', reply: async (request, signal) => {
      calls.push(request)
      return reply(request, signal)
    } })
    return { store, calls }
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-doc-questions-'))
    await prepareProof(root)
    pool = await startInstallation(loadProof(root)[0]!)
    docs = new PostgresDocuments(pool)
    const folder = (await docs.saveFolder(owner, { parentId: null, name: 'Timetable', rule: '', access: { ...noAccess(), everyone: 'view' } })).value
    shared = await replace(await add(folder.id, 'schedule.txt', 'transit obsolete'), 'transit midday')
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('requires explicit consent, a valid question, an unambiguous scope and a present person before dispatch', async () => {
    const { store, calls } = simulate()
    const valid = { ...question, docId: shared.id }
    await expect(new DocumentQuestions(pool).ask(member, valid)).rejects.toBeInstanceOf(Refusal)
    for (const p of [
      { q: question.q, docId: shared.id }, { ...valid, consent: false }, { ...valid, consent: 'true' as never },
      { ...valid, q: '   ' }, { ...valid, q: 'x'.repeat(501) }, { ...valid, folderId: shared.folderId },
      { ...question, docId: '' }, { ...question, folderId: ' ' }
    ]) await expect(store.ask(member, p)).rejects.toBeInstanceOf(Refusal)
    await pool.query(`INSERT INTO people (id, name, role, about, created_at, removed_at) VALUES ('gone', 'Past', 'member', '', 1, 2)`)
    for (const who of ['gone', 'missing']) await expect(store.ask(who, valid)).rejects.toBeInstanceOf(Refusal)
    expect(calls).toEqual([])
  })

  it('sends only current visible text in the selected folder, with no tools, files or prior reads', async () => {
    const parentId = shared.folderId
    const hidden = (await docs.saveFolder(owner, { parentId, name: 'Restricted', rule: '', access: noAccess() })).value
    await add(hidden.id, 'restricted.txt', 'transit restricted')
    const approvals = (await docs.saveFolder(owner, {
      parentId, name: 'Approvals', rule: '', access: { ...noAccess(), people: { [member]: 'edit' } }, needsApproval: true
    })).value
    await add(approvals.id, 'pending.txt', 'transit pending', member)
    const draft = await add(approvals.id, 'draft.txt', 'transit draft', member)
    await docs.decide(owner, { id: draft.id, version: draft.version, ok: false, note: 'Revise' })
    await docs.trash(owner, (await add(parentId, 'discarded.txt', 'transit discarded')).id)
    const mine = (await docs.tree(member)).folders.find(f => f.privateTo === member)!
    await add(mine.id, 'elsewhere.txt', 'transit elsewhere', member)

    const { store, calls } = simulate()
    const result = await store.ask(member, { ...question, folderId: parentId })
    expect(result).toMatchObject({ found: true, answer: 'Midday [1]', sources: [{ n: 1, doc: shared, snippet: expect.stringContaining('midday') }] })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.tools).toBeUndefined()
    expect(calls[0]!.waits).toBeTypeOf('function')
    expect(calls[0]!.reads).toBeUndefined()
    expect(calls[0]!.input).toEqual([{ role: 'user', text: expect.any(String) }])
    expect(JSON.parse(calls[0]!.input[0]!.text)).toEqual({
      question: question.q, excerpts: [{ n: 1, name: shared.name, text: 'transit midday' }]
    })
    expect(JSON.stringify([calls, result])).not.toMatch(/obsolete|restricted|pending|draft|discarded|elsewhere/)
  })

  it('keeps a personal file private even from the owner and sends nothing when no source is available', async () => {
    const mine = (await docs.tree(member)).folders.find(f => f.privateTo === member)!
    const privateDoc = await add(mine.id, 'personal.txt', 'solstice midday', member)
    const { store, calls } = simulate()
    const p = { ...question, q: 'solstice' }
    for (const scope of [{}, { folderId: mine.id }, { docId: privateDoc.id }, { docId: 'missing' }]) {
      await expect(store.ask(owner, { ...p, ...scope })).resolves.toMatchObject({ found: false, sources: [] })
    }
    expect(calls).toEqual([])
    await expect(store.ask(member, p)).resolves.toMatchObject({ found: true, sources: [{ n: 1, doc: privateDoc }] })
    expect(calls).toHaveLength(1)
  })

  it('limits the prompt to six files and returns only the cited source', async () => {
    const folder = (await docs.saveFolder(owner, { parentId: null, name: 'Ferries', rule: '' })).value
    for (let i = 0; i < 7; i++) await add(folder.id, `ferry-${i}.txt`, `transit berth-${i}`)
    const { store, calls } = simulate()
    const result = await store.ask(owner, { ...question, folderId: folder.id })
    const { excerpts } = JSON.parse(calls[0]!.input[0]!.text)
    expect(excerpts).toHaveLength(6)
    expect(result.sources).toMatchObject([{ n: 1, doc: { name: excerpts[0].name }, snippet: excerpts[0].text }])
  })

  it('releases the connection while waiting and permits only one pending question per person', async () => {
    let resume!: () => void
    const wait = new Promise<void>(resolve => { resume = resolve })
    const { store, calls } = simulate(async () => {
      if (calls.length === 1) await wait
      return answer
    })
    const p = { ...question, docId: shared.id }
    const first = store.ask(member, p)
    try {
      await expect.poll(() => calls.length).toBe(1)
      await expect.poll(() => pool.totalCount - pool.idleCount).toBe(0)
      await expect(store.ask(member, { ...question, folderId: shared.folderId })).rejects.toBeInstanceOf(Refusal)
      await expect(store.ask(owner, p)).resolves.toMatchObject({ found: true })
      expect(calls).toHaveLength(2)
    } finally {
      resume()
    }
    await expect(first).resolves.toMatchObject({ found: true })
    await expect(store.ask(member, p)).resolves.toMatchObject({ found: true })
  })

  it.each(['trash', 'replace', 'unshare'])('discards an in-flight answer after a %s operation', async change => {
    const folder = { parentId: null, name: `Race ${change}`, rule: '' }
    const { id } = (await docs.saveFolder(owner, { ...folder, access: { ...noAccess(), everyone: 'view' } })).value
    const doc = await add(id, 'times.txt', 'transit midday')
    let changed = false
    const { store } = simulate(async () => {
      if (change === 'trash') await docs.trash(owner, doc.id)
      else if (change === 'replace') await replace(doc, 'transit midnight')
      else await docs.saveFolder(owner, { ...folder, id, access: noAccess() })
      changed = true
      return answer
    })
    await expect(store.ask(member, { ...question, docId: doc.id })).rejects.toBeInstanceOf(Refusal)
    expect(changed).toBe(true)
  })

  it('checks uncited excerpts too, but keeps the answer if only a new match arrives', async () => {
    const folder = (await docs.saveFolder(owner, { parentId: null, name: 'Routes', rule: '' })).value
    await add(folder.id, 'first.txt', 'transit midday')
    const p = { ...question, folderId: folder.id }
    const { store, calls } = simulate(async request => {
      if (calls.length === 1) await add(folder.id, 'second.txt', 'transit tomorrow')
      else {
        const uncited = JSON.parse(request.input[0]!.text).excerpts[1]
        const doc = (await docs.tree(owner)).docs.find(d => d.folderId === folder.id && d.name === uncited.name)!
        await docs.trash(owner, doc.id)
      }
      return answer
    })
    await expect(store.ask(owner, p)).resolves.toMatchObject({ found: true, sources: [{ n: 1, doc: { name: 'first.txt' } }] })
    await expect(store.ask(owner, p)).rejects.toBeInstanceOf(Refusal)
    expect((await docs.tree(owner)).docs.filter(d => d.folderId === folder.id && d.trashedAt)).toHaveLength(1)
  })

  it('checks talk_to_agents both before dispatch and when the reply arrives', async () => {
    const admin = new PostgresAdministration(pool)
    const { store, calls } = simulate(async () => {
      await admin.setMemberPermissions(owner, MEMBER_DEFAULTS.filter(p => p !== 'talk_to_agents'))
      return answer
    })
    try {
      const p = { ...question, docId: shared.id }
      await expect(store.ask(member, p)).rejects.toBeInstanceOf(Refusal)
      await expect(store.ask(member, p)).rejects.toBeInstanceOf(Refusal)
      expect(calls).toHaveLength(1)
    } finally {
      await admin.setMemberPermissions(owner, [...MEMBER_DEFAULTS])
    }
  })

  it('turns provider failures into refusals, never executes tools and permits a fresh question', async () => {
    const { store, calls } = simulate(async () => {
      if (calls.length === 1) throw new Error('private service failure')
      if (calls.length === 2) return { ok: false, reason: 'network' }
      if (calls.length === 3) return { ...answer, calls: [{ name: 'create_channel', arguments: '{}' }] }
      if (calls.length === 4) return { ...answer, cut: true }
      return answer
    })
    const p = { ...question, docId: shared.id }
    for (let i = 0; i < 4; i++) await expect(store.ask(member, p)).rejects.toBeInstanceOf(Refusal)
    await expect(store.ask(member, p)).resolves.toMatchObject({ found: true, answer: 'Midday [1]' })
    expect(calls).toHaveLength(5)
  })
})
