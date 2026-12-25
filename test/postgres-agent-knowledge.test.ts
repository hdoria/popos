// Only the HTTP transport is simulated. Inspect the actual stateless requests,
// including everything replayed to the provider after a read.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresDocuments } from '../src/core/postgres/documents'
import { openAiService } from '../src/core/postgres/openai-responses'
import { PersonalMemories } from '../src/core/postgres/memories'
import { MEMORY_PROMPT_BUDGET, STALE_DAYS } from '../src/shared/types'
import { PostgresPeople } from '../src/core/postgres/people'
import { PostgresRoutines } from '../src/core/postgres/routines'
import { answerRpc } from '../src/core/postgres/server-messages'
import { PostgresSkills } from '../src/core/postgres/skills'
import { PostgresWiki } from '../src/core/postgres/wiki'
import { EVERYTHING } from '../src/shared/access'
import { FILE_TOOL } from '../src/shared/agent-made-files'
import { AGENT_LIMITS } from '../src/shared/agents'
import { MAX_DOC_NAME, MAX_FOLDER_DEPTH, noAccess } from '../src/shared/docs'
import { L } from '../src/shared/lang'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const owner = FIXTURE.owner
const data = (text: string) => Buffer.from(text).toString('base64')
const answer = { type: 'message', content: [{ type: 'output_text', text: 'The final answer' }] }
let serial = 0
const read = (name: string, args: object = {}) => ({ type: 'function_call', call_id: 'call_' + (++serial), name, arguments: JSON.stringify(args) })
type Step = (signal: AbortSignal) => Promise<unknown> | unknown
interface Body {
  tools?: { name: string }[]
  input: { type?: string; output?: string }[]
}
interface Ids { prompt: string; searched: string }
// What a round may look up or propose. The file it may make instead has its own tests (postgres-made-files.test.ts).
const names = (body: Body) => body.tools?.map(t => t.name).filter(name => name !== FILE_TOOL) ?? []
const result = (body: Body) => {
  const last = body.input.at(-1)
  expect(last?.type).toBe('function_call_output')
  return JSON.parse(last!.output!)
}

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('agent knowledge on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let pool: Pool
  let docs: PostgresDocuments
  let wiki: PostgresWiki
  let server: ReturnType<typeof agentChat>
  let bodies: Body[]
  let steps: Step[]

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-knowledge-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation, ProofInstallation]
    pool = await startInstallation(alpha)
    docs = new PostgresDocuments(pool, { extract: async (_, bytes) => bytes.toString() })
    wiki = new PostgresWiki(pool)
  }, 300_000)

  afterEach(async () => { await server?.replies.stop() })
  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  async function setup(handle: string, wikiAccess: 'read' | 'none' = 'none') {
    bodies = []
    steps = []
    const service = openAiService({ TUCANO_OPENAI_API_KEY: 'sk-test-not-a-real-key-0000' }, async (_, init) => {
      bodies.push(JSON.parse(init.body))
      const out = await (steps.shift() ?? (() => answer))(init.signal)
      return { status: 200, json: async () => ({ status: 'completed', output: Array.isArray(out) ? out : [out] }) }
    })!
    server = agentChat(pool, { revocations: revocationsOf(alpha), service, limits: { timeoutMs: 5000 } })
    await server.replies.start()
    const { code } = await new PostgresAdministration(pool).createInvite(owner, { role: 'member' })
    const joined = await new PostgresPeople(pool).join(code, 'Person ' + (++serial))
    if ('error' in joined) throw new Error(joined.error)
    const actor = joined.person.id
    const agent = await server.agents.create(owner, { name: handle, handle, wiki: wikiAccess })
    const dm = (await server.agents.openDm(actor, agent.id)).id
    const send = (p: object = {}) => answerRpc(server.chat, { id: actor }, 'sendMessage', { conversationId: dm, text: 'Please look this up', ...p })
    const ask = async (p: object = {}) => {
      await send(p)
      await server.replies.idle()
      await server.chat.idle()
      const { rows } = await pool.query('SELECT id, status, reason, answer_id FROM agent_replies WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 1', [agent.id])
      return rows[0]
    }
    const folder = async (needsApproval = false) => (await docs.saveFolder(owner, { name: handle + ' files', parentId: null, rule: '', needsApproval,
      access: { ...noAccess(), people: { [actor]: 'edit' }, agents: { [agent.id]: 'read' } } })).value
    return { agent, actor, dm, ask, send, folder }
  }

  it('offers only the enabled wiki, and nothing but a page of it to propose once it read it', async () => {
    const { ask, agent } = await setup('archivist')
    await wiki.save(owner, { title: 'Building', kind: 'Project', body: 'Meet in the amethyst room' })
    expect(await ask()).toMatchObject({ status: 'done' })
    expect(names(bodies[0]!)).not.toContain('wiki_read')
    expect(JSON.stringify(bodies)).not.toContain('amethyst')
    await server.agents.update(owner, agent.id, { wiki: 'read' })
    steps.push(() => read('wiki_index'), () => read('wiki_search', { query: 'amethyst' }), () => read('wiki_read', { page: 'Building' }))
    expect(await ask()).toMatchObject({ status: 'done' })
    expect(bodies).toHaveLength(5)
    expect(names(bodies[1]!)).toContain('ask_question')
    expect(JSON.stringify(bodies[1])).not.toContain('amethyst')
    expect(result(bodies[2]!)).toContainEqual(expect.objectContaining({ title: 'Building' }))
    expect(names(bodies[2]!).toSorted()).toEqual(['create_wiki_page', 'wiki_index', 'wiki_read', 'wiki_search'])
    expect(result(bodies[3]!)).toContainEqual(expect.objectContaining({ title: 'Building' }))
    expect(result(bodies[4]!)).toMatchObject({ text: 'Meet in the amethyst room\n' })
    // A change to a page, only once it read one.
    expect(names(bodies[4]!).toSorted()).toEqual(['create_wiki_page', 'edit_wiki_page', 'wiki_index', 'wiki_read', 'wiki_search'])
  })

  describe('skill reads', () => {
    let skills: PostgresSkills
    const global = { name: 'brief', description: 'Write a brief', body: 'Summarize the findings.', agents: [] }
    beforeAll(() => { skills = new PostgresSkills(pool) })
    afterEach(async () => {
      for (const s of await skills.list(owner)) await skills.remove(owner, s.id, s.updatedAt)
    })

    it('lists only available names and descriptions, then reads bounded recipes without offering actions', async () => {
      const { agent, ask } = await setup('reviewer')
      const other = await server.agents.create(owner, { name: 'Planner', handle: 'planner' })
      await skills.save(owner, { name: 'planning', description: 'Other assignment', body: 'private-plan', agents: [other.id] })
      const old = await skills.save(owner, { name: 'legacy', description: 'Retired', body: 'obsolete-plan', agents: [] })
      await skills.archive(owner, old.id, true, old.updatedAt)
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(names(bodies[0]!)).not.toContain('list_skills')
      expect(names(bodies[0]!)).not.toContain('read_skill')

      const text = 'x'.repeat(12_000)
      await skills.save(owner, global)
      await skills.save(owner, { name: 'Revisão Final', description: 'Before release', body: text + 'hidden-tail', agents: [agent.id] })
      steps.push(() => read('list_skills', { query: '' }), () => read('read_skill', { skill: 'revisao-final' }), () => read('read_skill', { skill: 'brief' }))
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(names(bodies[1]!)).toEqual(expect.arrayContaining(['ask_question', 'list_skills', 'read_skill']))
      expect(result(bodies[2]!)).toEqual({ skills: [
        { name: 'brief', description: global.description }, { name: 'revisao-final', description: 'Before release' }
      ] })
      for (const b of [bodies[2]!, bodies[3]!]) expect(names(b).sort()).toEqual(['list_skills', 'read_skill'])
      expect(result(bodies[3]!)).toEqual({ name: 'revisao-final', text, truncated: true })
      expect(result(bodies[4]!)).toEqual({ name: 'brief', text: global.body, truncated: false })
      expect(names(bodies[4]!)).toEqual(names(bodies[3]!))
      expect(JSON.stringify(bodies.slice(0, 3))).not.toContain(global.body)

      steps.push(() => read('read_skill', { skill: 'planning' }), () => read('read_skill', { skill: 'legacy' }))
      expect(await ask()).toMatchObject({ status: 'done' })
      for (const b of bodies.slice(-2)) expect(result(b)).toEqual({ available: false })
      expect(JSON.stringify(bodies)).not.toMatch(/private-plan|obsolete-plan|hidden-tail/)
    })

    it('rechecks offline channel readers and keeps global recipes available when a reader loses sight of the agent', async () => {
      const { agent, ask } = await setup('coach')
      const admin = new PostgresAdministration(pool)
      const channel = { conversationId: FIXTURE.general, text: '@coach explain this' }
      await skills.save(owner, global)
      await skills.save(owner, { name: 'coaching', description: 'Team only', body: 'limited-advice', agents: [agent.id] })
      try {
        steps.push(() => read('read_skill', { skill: 'coaching' }), async () => {
          await admin.setPersonAccess(owner, FIXTURE.member, { ...EVERYTHING, mode: 'picked', channels: [FIXTURE.general] })
          return answer
        })
        expect(await ask(channel)).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
        expect(result(bodies[1]!)).toMatchObject({ text: 'limited-advice' })
        steps.push(() => read('list_skills', { query: '' }), () => read('read_skill', { skill: 'coaching' }), () => read('read_skill', { skill: 'brief' }))
        expect(await ask(channel)).toMatchObject({ status: 'done' })
        expect(result(bodies[3]!)).toEqual({ skills: [{ name: 'brief', description: global.description }] })
        expect(result(bodies[4]!)).toEqual({ available: false })
        expect(result(bodies[5]!)).toEqual({ name: 'brief', text: global.body, truncated: false })
        expect(JSON.stringify(bodies.slice(2))).not.toMatch(/limited-advice|Team only/)
      } finally {
        await admin.setPersonAccess(owner, FIXTURE.member, EVERYTHING)
      }
    })

    it.each(['reassigned', 'archived', 'edited'])('refuses publication after a read recipe is %s', async change => {
      const { agent, ask } = await setup('author-' + change)
      await skills.save(owner, global)
      const s = await skills.save(owner, { name: 'proof', description: 'Check a draft', body: 'Original recipe', agents: [agent.id] })
      steps.push(() => read('read_skill', { skill: s.name }), async () => {
        if (change === 'archived') await skills.archive(owner, s.id, true, s.updatedAt)
        else if (change === 'edited') await skills.save(owner, { ...s, body: 'New recipe' }, s.updatedAt)
        else {
          const other = await server.agents.create(owner, { name: 'Publisher', handle: 'publisher' })
          await skills.save(owner, { ...s, agents: [other.id] }, s.updatedAt)
        }
        return answer
      })
      expect(await ask()).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
      expect(result(bodies[1]!)).toEqual({ name: s.name, text: s.body, truncated: false })
    })
  })

  it('matches, summarizes and reads only the official version, even when a newer draft contains the search term', async () => {
    const { ask, folder, actor } = await setup('inspector')
    const f = await folder(true)
    const d = await docs.add(owner, { folderId: f.id, name: 'plan.txt', data: data('official-birch') })
    await docs.addVersion(actor, { id: d.id, folderId: f.id, expectedVersion: d.version, name: d.name, data: data('draft-cedar') })
    steps.push(() => read('docs_list', { folder: null }), () => read('docs_search', { folder: f.id, query: 'cedar' }), () => read('docs_read', { document: d.id }))
    expect(await ask()).toMatchObject({ status: 'done' })
    expect(result(bodies[1]!).documents).toContainEqual(expect.objectContaining({ version: 1, id: d.id }))
    expect(result(bodies[2]!)).toEqual({ documents: [] })
    expect(result(bodies[3]!)).toMatchObject({ version: 1, text: 'official-birch' })
    expect(JSON.stringify(bodies)).not.toContain('draft-cedar')
    steps.push(() => read('docs_search', { folder: null, query: 'birch' }))
    await ask()
    expect(result(bodies.at(-1)!).documents).toContainEqual(expect.objectContaining({ id: d.id, excerpt: 'official-birch' }))
    const draft = await docs.add(actor, { folderId: f.id, name: 'pending.txt', data: data('pending-only') })
    expect(draft.status).toBe('review')
    steps.push(() => read('docs_read', { document: f.name + '/' + d.name }), () => read('docs_read', { document: draft.name }))
    expect(await ask()).toMatchObject({ status: 'done' })
    expect(result(bodies.at(-2)!)).toEqual(result(bodies[3]!))
    expect(result(bodies.at(-1)!)).toEqual({ available: false })
    for (const text of ['draft-cedar', 'pending-only']) expect(JSON.stringify(bodies)).not.toContain(text)
  })

  it('counts all readable direct files of a listed folder without counting trash, subfolders or pending files', async () => {
    const { ask, folder, actor } = await setup('countfiles')
    const f = await folder(true)
    const nested = (await docs.saveFolder(owner, { parentId: f.id, name: 'Nested', rule: '' })).value
    const add = (folderId: string, name: string) => docs.add(owner, { folderId, name, data: data('visible') })
    const first = await add(f.id, 'first.txt')
    await docs.addVersion(actor, { id: first.id, folderId: f.id, name: first.name, expectedVersion: first.version, data: data('hidden revision') })
    for (let i = 0; i < 16; i++) await add(f.id, 'report-' + i + '.txt')
    await add(nested.id, 'child.txt')
    await docs.trash(owner, (await add(f.id, 'gone.txt')).id)
    const pending = await docs.add(actor, { folderId: f.id, name: 'unapproved.txt', data: data('pending') })
    expect(pending.status).toBe('review')
    steps.push(() => read('docs_list', { folder: null }))
    expect(await ask()).toMatchObject({ status: 'done' })
    const listing = result(bodies[1]!)
    expect(listing.documents).toHaveLength(16)
    expect(listing.folders).toContainEqual({ id: f.id, name: f.name, path: f.name, fileCount: 17 })
    expect(JSON.stringify(listing)).not.toMatch(/unapproved|gone.txt|hidden revision/)
  })

  it('keeps a zero count valid when the requester submits a file for approval', async () => {
    const { ask, folder, actor } = await setup('countpending')
    const f = await folder(true)
    steps.push(() => read('docs_list', { folder: null }), async () => {
      const doc = await docs.add(actor, { folderId: f.id, name: 'draft.txt', data: data('not approved') })
      expect(doc.status).toBe('review')
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'done' })
    expect(result(bodies[1]!).folders).toContainEqual({ id: f.id, name: f.name, path: f.name, fileCount: 0 })
  })

  it('keeps an answer when another person approves the first file in a listed folder', async () => {
    const { ask, folder, actor } = await setup('countapproved')
    const f = await folder(true)
    const draft = await docs.add(actor, { folderId: f.id, name: 'draft.txt', data: data('waiting') })
    expect(draft.status).toBe('review')
    steps.push(() => read('docs_list', { folder: null }), async () => {
      const approved = await docs.decide(owner, { id: draft.id, version: draft.version, ok: true })
      expect(approved.status).toBe('official')
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'done' })
    expect(result(bodies[1]!).folders).toContainEqual({ id: f.id, name: f.name, path: f.name, fileCount: 0 })
  })

  // The file sits in a listed subfolder, so only its folder's count reached the service, never the file itself.
  it.each([
    ['adding a file', 'done', async ({ add }) => { await add('two.txt') }],
    ['a removal balanced by an addition', 'done', async ({ add, id }) => { await docs.trash(owner, id); await add('two.txt') }],
    ['trashing a file', 'refused', async ({ id }) => { await docs.trash(owner, id) }],
    ['moving a file out', 'refused', async ({ id, parentId }) => { await docs.move(owner, id, parentId) }],
    // No action takes back an approval in place, so set the row a withdrawn file would have.
    ['withdrawing a file', 'refused', async ({ id }) => {
      const { rowCount } = await pool.query("UPDATE documents SET status = 'draft', official_version = NULL, status_at = $2 WHERE id = $1", [id, Date.now()])
      expect(rowCount).toBe(1)
    }]
  ] as [string, 'done' | 'refused', (x: { id: string; parentId: string; add: (name: string) => Promise<{ id: string }> }) => Promise<void>][])(
    'rechecks the count of a listed folder after %s: %s', async (_, status, change) => {
      const { ask, folder } = await setup('count-' + (++serial))
      const f = await folder()
      const child = (await docs.saveFolder(owner, { parentId: f.id, name: 'Child', rule: '' })).value
      const add = (name: string) => docs.add(owner, { folderId: child.id, name, data: data('visible') })
      const { id } = await add('one.txt')
      steps.push(() => read('docs_list', { folder: f.id }), async () => {
        await change({ id, parentId: f.id, add })
        return answer
      })
      expect(await ask()).toMatchObject(status === 'done' ? { status } : { status, reason: 'revoked', answer_id: null })
      expect(result(bodies[1]!)).toEqual({
        folders: [{ id: child.id, name: child.name, path: f.name + '/' + child.name, fileCount: 1 }], documents: []
      })
    })

  it('matches unaccented words against approved filenames, summaries and text without matching the pending body', async () => {
    const { actor, ask, folder } = await setup('accent')
    const f = await folder(true)
    const doc = await docs.add(owner, {
      folderId: f.id, name: 'Previsão.md', summary: 'Crédito disponível',
      data: data('contexto '.repeat(60) + 'Orçamento do trimestre')
    })
    await docs.addVersion(actor, { id: doc.id, folderId: f.id, expectedVersion: doc.version, name: doc.name, data: data('Retificação pendente') })
    const search = (query: string) => () => read('docs_search', { folder: f.id, query })
    steps.push(search('orcamento'), search('PREVISAO'), search('credito'))
    expect(await ask()).toMatchObject({ status: 'done' })
    for (const b of bodies.slice(1)) expect(result(b).documents).toMatchObject([{ id: doc.id, version: 1 }])
    expect(result(bodies[1]!).documents[0].excerpt).toContain('Orçamento do trimestre')
    steps.push(search('retificacao'))
    await ask()
    expect(result(bodies.at(-1)!).documents).toEqual([])
    expect(JSON.stringify(bodies)).not.toContain('Retificação pendente')
  })

  // Runs the reads a few at a time (an answer takes at most so many, and stops at one it made already, however its
  // accents were written) and returns what each one sent back.
  async function readAll(ask: () => Promise<unknown>, calls: [string, object][]) {
    const out: any[] = []
    const chunks: [string, object][][] = []
    let made = new Set<string>()
    for (const call of calls) {
      const key = JSON.stringify(call).normalize('NFC')
      if (!chunks.length || made.has(key) || made.size === AGENT_LIMITS.steps) {
        chunks.push([])
        made = new Set()
      }
      made.add(key)
      chunks.at(-1)!.push(call)
    }
    for (const chunk of chunks) {
      for (const [name, args] of chunk) steps.push(() => read(name, args))
      expect(await ask()).toMatchObject({ status: 'done' })
      out.push(...bodies.slice(-chunk.length).map(result))
    }
    return out
  }
  const unknownFolder = { available: false }
  const ambiguousFolder = { available: false, ambiguous: true, use: 'the folder id from docs_list' }

  it('lists one folder by id or display path and searches its readable descendants by the whole path only', async () => {
    const { actor, ask, folder } = await setup('pathreader')
    const top = await folder()
    const child = async (parentId: string, name: string) => (await docs.saveFolder(owner, { parentId, name, rule: '' })).value
    const area = await child(top.id, 'Operações')
    const target = await child(area.id, 'Revisões')
    const month = await child(target.id, 'Março')
    const week = await child(month.id, 'Semana 1')
    const other = await child(top.id, 'Revisões')
    const blocked = (await docs.saveFolder(owner, { parentId: target.id, name: 'Restricted', rule: '',
      access: { ...noAccess(), people: { [actor]: 'edit' } } })).value
    const put = (folderId: string, name: string) => docs.add(owner, { folderId, name, data: data('quartz ' + name) })
    const direct = await put(target.id, 'direct.txt')
    const nested = await put(month.id, 'nested.txt')
    const deep = await put(week.id, 'weekly.txt')
    await put(other.id, 'elsewhere.txt')
    await put(blocked.id, 'restricted.txt')

    const path = [top.name, area.name, target.name].join('/')
    const search = (folder: string): [string, object] => ['docs_search', { folder, query: 'quartz' }]
    const [byId, byPath, matches] = await readAll(ask, [['docs_list', { folder: target.id }], ['docs_list', { folder: path }], search(path)])
    expect(byId).toEqual({
      folders: [{ id: month.id, name: month.name, path: path + '/' + month.name, fileCount: 1 }],
      documents: [expect.objectContaining({ id: direct.id, name: direct.name, folder: target.id })]
    })
    expect(byPath).toEqual(byId)
    expect(matches.documents).toHaveLength(3)
    expect(matches.documents).toEqual(expect.arrayContaining([direct, nested, deep].map(d =>
      expect.objectContaining({ id: d.id, name: d.name, folder: d.folderId, excerpt: 'quartz ' + d.name }))))
    for (const value of [blocked.id, blocked.name, 'restricted.txt', 'elsewhere.txt']) expect(JSON.stringify(bodies)).not.toContain(value)

    // Typed by hand, without case or accents, the whole path still finds it; a suffix or a lone name never does.
    const [loose, ...misses] = await readAll(ask, [search(path.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()),
      search('Operações/Revisões'), search('Revisões'), search('missing'), search(path + '/'),
      ['docs_list', { folder: 'Revisões' }], ['docs_list', { folder: blocked.id }]])
    expect(loose).toEqual(matches)
    for (const miss of misses) expect(miss).toEqual(unknownFolder)
  })

  it('starts a visible path below a hidden ancestor and refuses to resolve that ancestor', async () => {
    const { actor, agent, ask } = await setup('curator')
    const hidden = (await docs.saveFolder(owner, { parentId: null, name: 'Hidden vault', rule: '',
      access: { ...noAccess(), agents: { [agent.id]: 'read' } } })).value
    const shared = (await docs.saveFolder(owner, { parentId: hidden.id, name: 'Público', rule: '',
      access: { ...noAccess(), people: { [actor]: 'view' }, agents: { [agent.id]: 'read' } } })).value
    const visible = await docs.add(owner, { folderId: shared.id, name: 'note.txt', data: data('amber note') })
    await docs.add(owner, { folderId: hidden.id, name: 'sealed.txt', data: data('amber secret') })
    const search = (folder: string): [string, object] => ['docs_search', { folder, query: 'amber' }]
    const [roots, ...found] = await readAll(ask, [['docs_list', { folder: null }], ['docs_list', { folder: 'Público' }], search('Público')])
    expect(roots.folders).toContainEqual({ id: shared.id, name: shared.name, path: shared.name, fileCount: 1 })
    for (const r of found) expect(r.documents).toEqual([expect.objectContaining({ id: visible.id })])
    const sent = JSON.stringify(bodies)
    for (const value of [hidden.name, hidden.id, 'sealed.txt', 'amber secret']) expect(sent).not.toContain(value)

    const full = hidden.name + '/' + shared.name
    for (const r of await readAll(ask, [['docs_list', { folder: full }], search(full), search(hidden.id)])) expect(r).toEqual(unknownFolder)
  })

  it('refuses a path two readable folders show and points to their ids, which still work', async () => {
    const { actor, agent, ask } = await setup('twins')
    const twin = async (n: string) => {
      const parent = (await docs.saveFolder(owner, { parentId: null, name: 'Sealed ' + n + ' ' + agent.id, rule: '' })).value
      const f = (await docs.saveFolder(owner, { parentId: parent.id, name: 'Público', rule: '',
        access: { ...noAccess(), people: { [actor]: 'view' }, agents: { [agent.id]: 'read' } } })).value
      return { f, d: await docs.add(owner, { folderId: f.id, name: n + '.txt', data: data('teal ' + n) }) }
    }
    const [a, b] = [await twin('a'), await twin('b')]
    const [roots, list, search, byA, byB] = await readAll(ask, [['docs_list', { folder: null }], ['docs_list', { folder: 'Público' }],
      ['docs_search', { folder: 'público', query: 'teal' }], ['docs_list', { folder: a.f.id }], ['docs_list', { folder: b.f.id }]])
    expect(roots.folders).toEqual(expect.arrayContaining([a, b].map(({ f }) => ({ id: f.id, name: 'Público', path: 'Público', fileCount: 1 }))))
    expect(list).toEqual(ambiguousFolder)
    expect(search).toEqual(ambiguousFolder)
    expect(byA.documents).toEqual([expect.objectContaining({ id: a.d.id })])
    expect(byB.documents).toEqual([expect.objectContaining({ id: b.d.id })])
  })

  // Every path docs_list shows, copied back as it came, lists that same folder: names with a separator, bidi controls,
  // names blank once shown, only combining marks, what sits under all of them, and the deepest, longest path there is.
  it('opens every folder by the path docs_list shows for it', async () => {
    const { ask, folder } = await setup('copy-back')
    const top = await folder()
    const made: { id: string; name: string }[] = [top]
    const child = async (parentId: string, name: string) => {
      const f = (await docs.saveFolder(owner, { parentId, name, rule: '' })).value
      made.push(f)
      await docs.add(owner, { folderId: f.id, name: 'in-' + made.length + '.txt', data: data('onyx ' + made.length) })
      return f
    }
    const odd = ['Q1 › Vendas', 'Contratos \u202eftp.exe\u202c', '\u202e\u202c', '›', 'A ›', '\u0301\u0300']
    for (const name of odd) await child((await child(top.id, name)).id, 'Limpo')
    let at = top.id
    for (let depth = 1; depth <= MAX_FOLDER_DEPTH; depth++) at = (await child(at, String(depth) + '\u{1F4C1}'.repeat(MAX_DOC_NAME - 1))).id
    expect(made.find(f => f.name.includes('\u202e'))?.name).toContain('\u202e')

    // Each folder's path comes from its parent's listing (the top one's from the list of roots).
    const listings = await readAll(ask, [['docs_list', { folder: null }], ...made.map(f => ['docs_list', { folder: f.id }] as [string, object])])
    const shown = new Map<string, string>()
    for (const l of listings) for (const f of l.folders as { id: string; path: string }[]) shown.set(f.id, f.path)
    const paths = made.map(f => shown.get(f.id)!)
    expect(paths.every(Boolean)).toBe(true)
    expect(new Set(paths).size).toBe(made.length)
    expect(JSON.stringify(listings)).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/)
    expect(paths).toEqual(expect.arrayContaining([top.name, top.name + '/Q1 › Vendas/Limpo', top.name + '/Contratos ftp.exe', top.name + '/',
      top.name + '//Limpo', top.name + '/›/Limpo', top.name + '/A ›/Limpo']))
    const deepest = paths.at(-1)!
    expect([...deepest]).toHaveLength([...top.name].length + MAX_FOLDER_DEPTH * (MAX_DOC_NAME + 1))

    const copied = await readAll(ask, paths.map(path => ['docs_list', { folder: path }] as [string, object]))
    copied.forEach((r, i) => expect(r).toEqual(listings[i + 1]))
    // The stored name, bidi controls and all, opens the folder shown without them.
    const tricky = made.find(f => f.name.includes('\u202e') && f.name.startsWith('Contratos'))!
    const [stored] = await readAll(ask, [['docs_list', { folder: top.name + '/' + tricky.name }]])
    expect(stored).toEqual(listings[made.indexOf(tricky) + 1])
  }, 120_000)

  it.each(['docs_list', 'docs_search'])('drops an answer when a requested ancestor is renamed after %s', async tool => {
    const { ask, folder } = await setup(tool === 'docs_list' ? 'path-list' : 'path-search')
    const top = await folder()
    const branch = (await docs.saveFolder(owner, { parentId: top.id, name: 'Projects', rule: '' })).value
    const doc = await docs.add(owner, { folderId: branch.id, name: 'memo.txt', data: data('indigo memo') })
    const path = top.name + '/' + branch.name
    steps.push(() => read(tool, { folder: path, ...(tool === 'docs_search' ? { query: 'indigo' } : {}) }), async () => {
      await docs.saveFolder(owner, { id: top.id, name: top.name + ' renamed', parentId: null, rule: '' })
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
    expect(bodies).toHaveLength(2)
    expect(result(bodies[1]!).documents).toEqual([expect.objectContaining({ id: doc.id, version: doc.version })])
  })

  it.each(['docs_list', 'docs_search'])('rejects a %s result that moves outside the selected folder but stays readable', async tool => {
    const { ask, folder } = await setup(tool === 'docs_list' ? 'move-list' : 'move-search')
    const top = await folder()
    const section = (await docs.saveFolder(owner, { parentId: top.id, name: 'Sources', rule: '' })).value
    const child = (await docs.saveFolder(owner, { parentId: section.id, name: 'Reports', rule: '' })).value
    const doc = await docs.add(owner, { folderId: child.id, name: 'annual.txt', data: data('annual report') })
    steps.push(() => read(tool, { folder: section.id, ...(tool === 'docs_search' ? { query: 'annual' } : {}) }), async () => {
      await docs.saveFolder(owner, { id: child.id, parentId: top.id, name: child.name, rule: '' })
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
    const sent = result(bodies[1]!)
    if (tool === 'docs_list') expect(sent.folders).toEqual([{ id: child.id, name: child.name, path: [top.name, section.name, child.name].join('/'), fileCount: 1 }])
    else expect(sent.documents).toEqual([expect.objectContaining({ id: doc.id })])
    steps.push(() => read('docs_read', { document: doc.id }))
    expect(await ask()).toMatchObject({ status: 'done' })
    expect(result(bodies.at(-1)!)).toMatchObject({ id: doc.id, text: 'annual report' })
  })

  describe('docs_read references', () => {
    const open = (document: string) => () => read('docs_read', { document })
    const opens = (refs: string[]) => refs.map(document => ['docs_read', { document }] as [string, object])
    const child = async (parentId: string, name: string) => (await docs.saveFolder(owner, { parentId, name, rule: '' })).value
    const put = (folderId: string, text: string, name = 'Balanço.md') => docs.add(owner, { folderId, name, data: data(text) })
    const unknown = { available: false }
    const ambiguous = { available: false, ambiguous: true, use: 'the document id from docs_list or docs_search' }

    it('opens a readable live file by id, whole path or unique name and never guesses between copies', async () => {
      const { actor, ask, folder } = await setup('ledger')
      const top = await folder()
      const area = await child(top.id, 'Operações')
      const blocked = (await docs.saveFolder(owner, { parentId: top.id, name: 'Restricted', rule: '',
        access: { ...noAccess(), people: { [actor]: 'view' } } })).value
      const archive = await child(top.id, 'Archive')
      const doc = await put(area.id, 'current balance')
      const hidden = await put(blocked.id, 'hidden balance')
      const trash = await put(archive.id, 'deleted balance')
      await docs.trash(owner, trash.id)
      const path = top.name + '/Operações/Balanço.md'
      const [byId, ...same] = await readAll(ask, opens([doc.id, path, top.name + '/OPERACOES/bALANCO.MD', path.normalize('NFD'), 'Balanço.md', 'balanco.md']))
      expect(byId).toMatchObject({ id: doc.id, name: doc.name, path, text: 'current balance' })
      for (const r of same) expect(r).toEqual(byId)

      // Neither a piece of a path, nor a file the agent can't read or that is in the trash.
      for (const r of await readAll(ask, opens(['Operações/Balanço.md', path.replaceAll('/', ' › '), 'missing.md', hidden.id, trash.id,
        top.name + '/Restricted/Balanço.md', top.name + '/Archive/Balanço.md']))) expect(r).toEqual(unknown)

      const other = await put(top.id, 'other balance')
      const [twice, loosely, stillId, stillPath, second] = await readAll(ask, opens(['Balanço.md', 'balanco.md', doc.id, path, top.name + '/Balanço.md']))
      expect([twice, loosely]).toEqual([ambiguous, ambiguous])
      expect([stillId, stillPath]).toEqual([byId, byId])
      expect(second).toMatchObject({ id: other.id, text: 'other balance' })
      // Only the ids the test itself typed may appear, never what those files say.
      for (const value of ['hidden balance', 'deleted balance']) expect(JSON.stringify(bodies)).not.toContain(value)
    })

    // Every path and name docs_list and docs_search show, copied back as it came, opens that same file or says to use the id.
    it('opens every file by the path or name it is shown with', async () => {
      const { ask, folder } = await setup('copy-file')
      const top = await folder()
      const places = [top, await child(top.id, 'Q1 › Vendas'), await child(top.id, '\u202e\u202c')]
      const files = ['Q1 › Vendas.txt', 'a/b.txt', '›.txt', 'Contratos \u202eftp.exe\u202c.txt', '\u202e\u202c.txt', '\u0301.txt', 'caf\u00e9.txt', 'cafe\u200e\u0301.txt']
      const made: { id: string; name: string }[] = []
      for (const name of files) made.push(await put(top.id, 'onyx', name))
      for (const [i, p] of places.slice(1).entries()) made.push(await put(p.id, 'onyx', 'only-' + i + '.txt'), await put(p.id, 'onyx', 'shared.txt'))
      let at = top.id
      for (let depth = 1; depth <= MAX_FOLDER_DEPTH; depth++) at = (await child(at, String(depth) + '\u{1F4C1}'.repeat(MAX_DOC_NAME - 1))).id
      const longest = await put(at, 'onyx', '\u{1F4C4}'.repeat(MAX_DOC_NAME - 4) + '.txt')
      made.push(longest)
      expect([...longest.name]).toHaveLength(MAX_DOC_NAME)
      expect(made.some(d => d.name.includes('\u202e'))).toBe(true)

      const listed = await readAll(ask, [...places.map(p => p.id), at].flatMap(folder =>
        [['docs_list', { folder }], ['docs_search', { folder, query: 'onyx' }]] as [string, object][]))
      const shown = new Map<string, { id: string; name: string; path: string }>()
      for (const l of listed) for (const { id, name, path } of l.documents) {
        if (shown.has(id)) expect(shown.get(id)).toEqual({ id, name, path })
        shown.set(id, { id, name, path })
      }
      const all = [...shown.values()]
      expect(all.map(d => d.id).sort()).toEqual(made.map(d => d.id).sort())
      expect(JSON.stringify(listed)).not.toMatch(/[\u200e\u202a-\u202e\u2066-\u2069]/)
      expect([...shown.get(longest.id)!.path]).toHaveLength([...top.name].length + (MAX_FOLDER_DEPTH + 1) * (MAX_DOC_NAME + 1))
      for (const key of ['path', 'name'] as const) {
        const got = await readAll(ask, opens(all.map(d => d[key])))
        for (const [i, d] of all.entries()) {
          const alike = all.filter(o => o[key].normalize('NFC') === d[key].normalize('NFC'))
          if (alike.length > 1) expect(got[i]).toEqual(ambiguous)
          else expect(got[i]).toMatchObject({ ...d, text: 'onyx' })
        }
        expect(got.filter(r => r.ambiguous)).toHaveLength(key === 'path' ? 2 : 4)
      }
      // The stored name, bidi controls and all, does not stop the reply either.
      const tricky = made.find(d => d.name.startsWith('Contratos'))!
      const [stored] = await readAll(ask, opens([top.name + '/' + tricky.name]))
      expect(stored).toMatchObject({ id: tricky.id })
    }, 120_000)

    it('refuses an id that is also another file’s name, also when it becomes one during the reply', async () => {
      const { ask, folder } = await setup('impostor')
      const top = await folder()
      const doc = await put(top.id, 'real text', 'real.txt')
      const other = await put(top.id, 'other text', 'other.txt')
      const rename = () => pool.query('UPDATE documents SET name = $1 WHERE id = $2', [doc.id, other.id])
      steps.push(open(doc.id), async () => { await rename(); return answer })
      expect(await ask()).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
      expect(result(bodies[1]!)).toMatchObject({ id: doc.id, text: 'real text' })
      const [byId, byName] = await readAll(ask, opens([doc.id, 'real.txt']))
      expect(byId).toEqual(ambiguous)
      expect(byName).toMatchObject({ id: doc.id })
    })

    const changes = ['file renamed', 'folder renamed', 'path duplicated', 'name duplicated', 'name taken by another file'] as const
    it.each(changes.flatMap(change => [[change, 'before a follow-up'], [change, 'before publishing']] as const))('drops the answer when a reference is stale: %s, %s', async (change, when) => {
      const { ask, folder } = await setup('stale-' + changes.indexOf(change) + (when === 'before publishing' ? 'p' : 'f'))
      const top = await folder()
      const area = await child(top.id, 'Revisões')
      const doc = await put(area.id, 'original balance')
      const next = when === 'before publishing' ? answer : open(doc.id)()
      steps.push(open(change === 'name duplicated' ? doc.name : change === 'name taken by another file' ? 'balanco.md' : top.name + '/revisoes/balanco.md'), async () => {
        if (change === 'folder renamed') await docs.saveFolder(owner, { ...area, name: 'Closed' })
        else if (change === 'path duplicated') await put(area.id, 'competing balance', 'Balan\u200eço.md')
        else if (change === 'name duplicated') await put(top.id, 'competing balance')
        // The exact name now belongs to another file. The one already read keeps its path, version and access.
        else if (change === 'name taken by another file') await put(top.id, 'competing balance', 'balanco.md')
        else await docs.rename(owner, doc.id, 'Closed.md')
        return next
      })
      expect(await ask()).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
      expect(bodies).toHaveLength(2)
      expect(result(bodies[1]!)).toMatchObject({ id: doc.id, text: 'original balance' })
      const [byId] = await readAll(ask, opens([doc.id]))
      expect(byId).toMatchObject({ id: doc.id, text: 'original balance' })
      expect(JSON.stringify(bodies)).not.toContain('competing balance')
    })

    it('keeps the answer when an unrelated file appears, and drops it when a folder in the shown path is hidden', async () => {
      const { agent, actor, ask, folder } = await setup('bystander')
      const top = await folder()
      const access = { ...noAccess(), people: { [actor]: 'edit' as const }, agents: { [agent.id]: 'read' as const } }
      const area = (await docs.saveFolder(owner, { parentId: top.id, name: 'Shared', rule: '', access })).value
      const doc = await put(area.id, 'steady balance')
      steps.push(open(doc.name), async () => { await put(area.id, 'noise', 'noise.md'); return answer })
      expect(await ask()).toMatchObject({ status: 'done' })
      steps.push(open(doc.id), async () => {
        await docs.saveFolder(owner, { id: top.id, parentId: null, name: top.name, rule: '', access: { ...noAccess(), people: { [actor]: 'edit' } } })
        return answer
      })
      expect(await ask()).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
      const [now] = await readAll(ask, opens([doc.id]))
      expect(now).toMatchObject({ id: doc.id, path: 'Shared/Balanço.md' })
    })
  })

  it('uses personal documents only for this send in the caller’s DM, including on retry', async () => {
    const { actor, ask, send } = await setup('personal')
    const file = async (who: string, text: string) => {
      const f = (await docs.tree(who)).folders.find(f => f.privateTo === who)!
      return docs.add(who, { folderId: f.id, name: 'note.txt', data: data(text) })
    }
    const mine = await file(actor, 'my-private-line')
    const theirs = await file(owner, 'their-private-line')
    await ask()
    expect(names(bodies[0]!)).not.toContain('docs_list')
    steps.push(() => read('docs_read', { document: theirs.id }), () => read('docs_read', { document: mine.id }))
    const consent = { sharePersonalDocs: true, clientId: 'private-notes' }
    expect(await ask(consent)).toMatchObject({ status: 'done' })
    expect(result(bodies[2]!)).toEqual({ available: false })
    expect(result(bodies[3]!)).toMatchObject({ text: 'my-private-line' })
    expect(JSON.stringify(bodies)).not.toContain('their-private-line')
    await ask(consent)
    expect(bodies).toHaveLength(4)
    await expect(send({ clientId: consent.clientId })).rejects.toThrow(L('core.postgresChat.sendConflict'))
    await expect(send({ ...consent, text: '  ', clientId: 'empty' })).rejects.toThrow()
    await expect(send({ sharePersonalDocs: true, conversationId: FIXTURE.general, text: '@personal look' })).rejects.toThrow(L('core.agentKnowledge.dmOnly'))
    await ask()
    expect(bodies).toHaveLength(5)
    expect(names(bodies[4]!)).not.toContain('docs_read')
    expect(JSON.stringify(bodies[4])).not.toContain('my-private-line')
  })

  it('counts offline readers of an open channel and rechecks membership before publication', async () => {
    const { actor, folder, ask } = await setup('observer')
    const f = await folder()
    const d = await docs.add(owner, { folderId: f.id, name: 'guide.txt', data: data('limited-violet') })
    const text = '@observer explain this'
    await ask({ conversationId: FIXTURE.general, text })
    expect(names(bodies[0]!)).not.toContain('docs_read')
    const channels = new PostgresChannels(pool, server.chat)
    const id = await channels.createChannel({ id: owner }, { name: 'consultation', people: [actor] })
    const { code } = await new PostgresAdministration(pool).createInvite(owner, { role: 'member' })
    const extra = await new PostgresPeople(pool).join(code, 'Late reader')
    if ('error' in extra) throw new Error(extra.error)
    steps.push(() => read('docs_read', { document: d.id }), async () => {
      await server.chat.setChannelPeople({ id: owner }, { id, people: [owner, actor, extra.person.id] })
      return answer
    })
    expect(await ask({ conversationId: id, text })).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
    expect(result(bodies[2]!)).toMatchObject({ text: 'limited-violet' })
  })

  it('stops a wiki lookup before the provider receives anything once permission is withdrawn', async () => {
    const { agent, ask } = await setup('historian', 'read')
    await wiki.save(owner, { title: 'Almanac', kind: 'Project', body: 'unshared-plum' })
    steps.push(async () => {
      await server.agents.update(owner, agent.id, { wiki: 'none' })
      return read('wiki_read', { page: 'Almanac' })
    })
    expect(await ask()).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
    expect(bodies).toHaveLength(1)
    expect(JSON.stringify(bodies)).not.toContain('unshared-plum')
  })

  it('does not replay a document after its folder grant is removed', async () => {
    const { actor, ask, folder } = await setup('proofreader')
    const f = await folder()
    const d = await docs.add(owner, { folderId: f.id, name: 'schedule.txt', data: data('obsolete date') })
    steps.push(() => read('docs_read', { document: d.id }), async () => {
      await docs.saveFolder(owner, { id: f.id, parentId: null, name: f.name, rule: '', access: { ...noAccess(), people: { [actor]: 'edit' } } })
      return read('docs_list', { folder: null })
    })
    expect(await ask()).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
    expect(bodies).toHaveLength(2)
    expect(result(bodies[1]!)).toMatchObject({ text: 'obsolete date' })
  })

  it('keeps a listing valid when an unrelated page and file appear, but drops an answer to a replaced one', async () => {
    const { ask, folder } = await setup('librarian', 'read')
    const f = await folder()
    const { id, version, name } = await docs.add(owner, { folderId: f.id, name: 'first.txt', data: data('first') })
    await wiki.save(owner, { title: 'Atlas', kind: 'Project', body: 'original' })
    steps.push(() => read('wiki_index'), () => read('docs_list', { folder: f.id }), async () => {
      await wiki.save(owner, { title: 'Other', kind: 'Project', body: 'unrelated' })
      await docs.add(owner, { folderId: f.id, name: 'another.txt', data: data('other') })
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'done' })
    expect(bodies).toHaveLength(3)
    // A page edited meanwhile is read again (postgres-reply-page-edits.test.ts).
    steps.push(() => read('docs_read', { document: id }), async () => {
      await docs.addVersion(owner, { id, folderId: f.id, expectedVersion: version, name, data: data('second') })
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'refused', answer_id: null })
    expect(result(bodies.at(-1)!)).toMatchObject({ text: 'first' })
  })

  it('cannot use an archived personal revision even if an old official pointer names it', async () => {
    const { ask, actor, folder } = await setup('editorial')
    const f = await folder(true)
    const home = (await docs.tree(actor)).folders.find(f => f.privateTo === actor)!
    const d = await docs.add(actor, { folderId: home.id, name: 'journal.txt', data: data('private-archive') })
    await docs.addVersion(actor, { id: d.id, folderId: home.id, expectedVersion: d.version, name: d.name, data: data('pending-share') })
    await docs.move(actor, d.id, f.id)
    // Simulate a stale pointer after a restore. Never use the caller's own
    // rights to open an archived personal revision of a shared file.
    await pool.query("UPDATE documents SET official_version=1 WHERE id=$1 AND status='review' RETURNING id", [d.id])
      .then(r => expect(r.rowCount).toBe(1))
    steps.push(() => read('docs_read', { document: d.id }), () => read('docs_search', { query: 'archive', folder: null }))
    expect(await ask({ sharePersonalDocs: true })).toMatchObject({ status: 'done' })
    expect(result(bodies[1]!)).toEqual({ available: false })
    expect(result(bodies[2]!)).toEqual({ documents: [] })
    expect(JSON.stringify(bodies)).not.toContain('private-archive')
  })

  it('checks the actual key returned by search even when an older page title would generate a different key', async () => {
    const { ask } = await setup('zoologist', 'read')
    await wiki.save(owner, { title: 'Alpaca', kind: 'Project', body: 'Highland pasture' })
    await pool.query("UPDATE wiki_pages SET key='former-title' WHERE title='Alpaca'")
    steps.push(() => read('wiki_search', { query: 'pasture' }), async () => {
      await pool.query("DELETE FROM wiki_pages WHERE key='former-title'")
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'refused', answer_id: null })
    expect(result(bodies[1]!)).toEqual([expect.objectContaining({ title: 'Alpaca' })])
    expect(JSON.stringify(bodies)).not.toContain('former-title')
  })

  describe('thread lookups', () => {
    const search = () => read('search_threads', { query: 'atlas' })
    const first = () => read('read_thread', { thread: '1' })
    // Seed history without dispatching a reply for every person speaking in a DM.
    async function post(conversation: string, person: string, text: string, thread?: string, at = Date.now()) {
      const id = 'thread-message-' + (++serial)
      await pool.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id)
        VALUES ($1, $2, 'person', $3, $4, $5, $6)`, [id, conversation, person, text, at, thread ?? null])
      return id
    }

    it('reads a published DM answer without exposing other DMs, attachments, summaries or the calling thread', async () => {
      const { actor, agent, dm, ask } = await setup('cartographer', 'read')
      const other = (await server.agents.openDm(owner, agent.id)).id
      await post(other, owner, 'private detour', await post(other, owner, 'Atlas elsewhere'))
      await new PostgresChannels(pool, server.chat).setThreads({ id: actor }, { conversationId: dm, on: true })
      steps.push(() => read('unknown_tool'), () => read('create_channel', { name: 'atlas-plans' }))
      expect(await ask({ text: 'Atlas failure' })).toMatchObject({ status: 'failed' })
      expect(await ask({ text: 'Atlas proposal' })).toMatchObject({ status: 'done' })
      const published = await ask({ text: 'Atlas route', files: [{ name: 'hidden-map.txt', data: data('hidden-map-data') }] })
      expect(published.status).toBe('done')
      // An answer that also proposed something to keep is an answer all the same.
      const kept = await pool.query(`INSERT INTO tool_approvals (id, reply_id, agent_id, conversation_id, requested_by, tool, args, created_at, expires_at)
        SELECT 'kept-' || r.id, r.id, r.agent_id, r.conversation_id, r.requested_by, 'remember', '{"text": "Only on the card"}', 1, 2 FROM agent_replies r
        WHERE r.conversation_id = $1 AND r.status = 'done' AND NOT EXISTS (SELECT 1 FROM tool_approvals t WHERE t.reply_id = r.id)`, [dm])
      expect(kept.rowCount).toBe(1)
      for (const body of bodies) expect(names(body)).not.toContain('search_threads')
      const summary = await pool.query(`UPDATE messages SET thread_summary = 'hidden-summary', thread_summary_at = at, thread_summary_until = at
        WHERE id = (SELECT thread_id FROM messages WHERE id = $1)
          AND EXISTS (SELECT 1 FROM message_attachments f WHERE f.message_id = messages.id)`, [published.answer_id])
      expect(summary.rowCount).toBe(1)
      const current = await post(dm, actor, 'Atlas today')
      await post(dm, actor, 'Still discussing', current)
      bodies = []
      steps.push(async () => {
        await post(dm, actor, 'too late', await post(dm, actor, 'Atlas after the request'))
        return search()
      }, first)
      const reply = await ask({ threadId: current, text: 'Find the previous Atlas discussion' })
      expect(reply.status).toBe('done')
      expect(bodies).toHaveLength(3)
      expect(names(bodies[0]!)).toEqual(expect.arrayContaining(['search_threads', 'wiki_index']))
      expect(names(bodies[0]!)).not.toContain('read_thread')
      expect(result(bodies[1]!)).toEqual({ threads: [{ thread: '1', root: 'Atlas route', last: 'The final answer' }] })
      expect(names(bodies[1]!)).toEqual(['read_thread'])
      expect(result(bodies[2]!)).toEqual({ messages: [{ kind: 'person', text: 'Atlas route' }, { kind: 'agent', text: 'The final answer' }] })
      expect(names(bodies[2]!)).toEqual([])
      expect(JSON.stringify(bodies)).not.toMatch(/private detour|Atlas elsewhere|hidden-map|hidden-summary|too late|Atlas after the request/)
      const { rows } = await pool.query('SELECT tool, status FROM reply_receipts WHERE reply_id = $1 ORDER BY round', [reply.id])
      expect(rows).toEqual([{ tool: 'search_threads', status: 'ok' }, { tool: 'read_thread', status: 'ok' }, { tool: null, status: 'ok' }])
    })

    it('ends tool use after an empty search and still publishes if the only unmatched reply disappears', async () => {
      const { actor, dm, ask } = await setup('emptylookup', 'read')
      const reply = await post(dm, actor, 'North', await post(dm, actor, 'Directions'))
      steps.push(search, async () => {
        const { rowCount } = await pool.query('DELETE FROM messages WHERE id = $1', [reply])
        expect(rowCount).toBe(1)
        return answer
      })
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(result(bodies[1]!)).toEqual({ threads: [] })
      expect(names(bodies[1]!)).toEqual([])
    })

    it('includes roots and replies from the first invite onward in an open channel with no membership list', async () => {
      const { actor, agent, ask } = await setup('openmapper')
      const floor = Number((await pool.query('SELECT min(created_at) AS at FROM invites')).rows[0].at)
      const id = await new PostgresChannels(pool, server.chat).createChannel({ id: owner }, {
        name: 'open-atlas', agentIds: [agent.id]
      }, floor - 2)
      const old = await post(id, owner, 'Atlas before invite', undefined, floor - 1)
      await post(id, owner, 'Later on the old root', old, floor)
      const current = await post(id, actor, 'Current discussion')
      const request = { conversationId: id, threadId: current, text: '@openmapper find the route' }
      expect(await ask(request)).toMatchObject({ status: 'done' })
      expect(names(bodies[0]!)).not.toContain('search_threads')

      const shared = await post(id, owner, 'Atlas at first invite', undefined, floor)
      await post(id, owner, 'Backdated reply', shared, floor - 1)
      await post(id, owner, 'Shared route', shared, floor)
      steps.push(search, first)
      expect(await ask(request)).toMatchObject({ status: 'done' })
      expect(result(bodies[2]!)).toEqual({ threads: [{ thread: '1', root: 'Atlas at first invite', last: 'Shared route' }] })
      expect(result(bodies[3]!)).toEqual({ messages: [{ kind: 'person', text: 'Atlas at first invite' }, { kind: 'person', text: 'Shared route' }] })
      expect(JSON.stringify(bodies)).not.toMatch(/Atlas before invite|Later on the old root|Backdated reply/)
    })

    it('requires both root and reply to be strictly later than a reader’s entry without a sequence', async () => {
      const { actor, agent, ask } = await setup('legacyreader')
      const joined = Date.now()
      const id = await new PostgresChannels(pool, server.chat).createChannel({ id: owner }, {
        name: 'legacy-entry', people: [actor, FIXTURE.member], agentIds: [agent.id]
      }, joined)
      const { rowCount } = await pool.query(`UPDATE conversation_people SET joined_after_seq = NULL
        WHERE conversation_id = $1 AND person_id = $2 AND joined_at = $3 AND NOT kept_access`, [id, FIXTURE.member, joined])
      expect(rowCount).toBe(1)
      const old = await post(id, owner, 'Atlas at entry', undefined, joined)
      await post(id, owner, 'Later on the old root', old, joined + 1)
      const shared = await post(id, owner, 'Atlas after entry', undefined, joined + 1)
      await post(id, owner, 'Reply at entry', shared, joined)
      await post(id, owner, 'After entry', shared, joined + 1)
      const current = await post(id, actor, 'Current discussion')
      steps.push(search, first)
      expect(await ask({ conversationId: id, threadId: current, text: '@legacyreader find the route' })).toMatchObject({ status: 'done' })
      expect(result(bodies[1]!)).toEqual({ threads: [{ thread: '1', root: 'Atlas after entry', last: 'After entry' }] })
      expect(result(bodies[2]!)).toEqual({ messages: [{ kind: 'person', text: 'Atlas after entry' }, { kind: 'person', text: 'After entry' }] })
      expect(JSON.stringify(bodies)).not.toMatch(/Atlas at entry|Later on the old root|Reply at entry/)
    })

    it('uses the reader sequence as well as the clock for roots and replies at entry', async () => {
      const { actor, agent, ask } = await setup('threadedge')
      const id = await new PostgresChannels(pool, server.chat).createChannel({ id: owner }, {
        name: 'entry-edge', people: [actor], agentIds: [agent.id]
      })
      const old = await post(id, actor, 'Atlas before entry')
      await server.chat.setChannelPeople({ id: owner }, { id, people: [owner, actor, FIXTURE.member] })
      const after = await post(id, actor, 'Atlas at entry')
      await post(id, owner, 'Later on the old root', old)
      await post(id, owner, 'Shared', after)
      const { rowCount } = await pool.query(`UPDATE messages m SET at = cp.joined_at
        FROM conversation_people cp WHERE cp.person_id = $1 AND cp.conversation_id = $2
        AND m.conversation_id = cp.conversation_id AND cp.joined_after_seq IS NOT NULL`, [FIXTURE.member, id])
      expect(rowCount).toBeGreaterThanOrEqual(4)
      steps.push(search)
      expect(await ask({ conversationId: id, text: '@threadedge look up the route' })).toMatchObject({ status: 'done' })
      expect(result(bodies[1]!)).toEqual({ threads: [{ thread: '1', root: 'Atlas at entry', last: 'Shared' }] })
    })

    it('keeps each message within the input limit even for supplementary characters', async () => {
      const { actor, dm, ask } = await setup('widecharacters')
      const supplementary = String.fromCodePoint(0x20000).repeat(3300)
      const id = await post(dm, actor, 'Atlas' + supplementary)
      await post(dm, actor, supplementary, id)
      steps.push(search, first)
      expect(await ask()).toMatchObject({ status: 'done' })
      for (const line of result(bodies[2]!).messages) {
        expect(line.text.length).toBeLessThanOrEqual(4000)
        expect(line.text).not.toMatch(/\p{Surrogate}/u)
      }
    })

    it('limits ranking to 400 replies and twelve distinct keywords', async () => {
      const { actor, dm, ask } = await setup('keywordbudget')
      const old = await post(dm, actor, 'Atlas outside the window')
      await post(dm, actor, 'Old reply', old)
      const root = await post(dm, actor, 'Compass')
      await pool.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id)
        SELECT $1 || '-' || n, $2, 'person', $3, 'Stop ' || n, $4, $1
        FROM generate_series(1, 400) AS n`, [root, dm, actor, Date.now()])
      const query = Array.from({ length: 12 }, (_, i) => 'unrelated' + i).join(' ') + ' compass'
      steps.push(search, () => answer, () => read('search_threads', { query }))
      await ask()
      await ask()
      expect(result(bodies[1]!)).toEqual({ threads: [] })
      expect(result(bodies[3]!)).toEqual({ threads: [] })
    })

    it('revokes a lookup when the channel unpins the agent and stops offering it on mentions', async () => {
      const { actor, agent, ask } = await setup('routepin')
      const channels = new PostgresChannels(pool, server.chat)
      const id = await channels.createChannel({ id: owner }, { name: 'maproom', agentIds: [agent.id] })
      await post(id, owner, 'North', await post(id, actor, 'Atlas'))
      const request = { conversationId: id, text: '@routepin find the route' }
      steps.push(search, async () => {
        await channels.setChannelMembers({ id: owner }, { id, agentIds: [] })
        return answer
      })
      expect(await ask(request)).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
      expect(names(bodies[1]!)).toEqual(['read_thread'])
      await ask(request)
      expect(names(bodies[2]!)).not.toContain('search_threads')
    })

    it('numbers at most five short previews and reads only the selected result', async () => {
      const { actor, dm, ask } = await setup('atlasreader')
      const pairs: { root: string; last: string }[] = []
      for (let i = 1; i <= 6; i++) {
        const topic = ('Atlas ' + i).padEnd(300, '.')
        const last = ('Route ' + i).padEnd(300, '!')
        pairs.push({ root: topic, last })
        await post(dm, actor, last, await post(dm, actor, topic))
      }
      steps.push(search, () => read('read_thread', { thread: '2' }))
      expect(await ask()).toMatchObject({ status: 'done' })
      const threads: { thread: string; root: string; last: string }[] = result(bodies[1]!).threads
      expect(threads).toHaveLength(5)
      expect(new Set(threads.map(hit => hit.root)).size).toBe(5)
      for (const [i, hit] of threads.entries()) {
        expect(hit).toEqual({ thread: String(i + 1), root: expect.stringMatching(/^Atlas [1-6]/), last: expect.stringMatching(/^Route [1-6]/) })
        expect(hit.root.length).toBeLessThanOrEqual(240)
        expect(hit.last.length).toBeLessThanOrEqual(240)
      }
      const selected = pairs.find(p => p.root.startsWith(threads[1]!.root) && p.last.startsWith(threads[1]!.last))!
      expect(result(bodies[2]!)).toEqual({ messages: [{ kind: 'person', text: selected.root }, { kind: 'person', text: selected.last }] })
    })

    it('keeps the root and eleven most recent replies in order, within the text budget', async () => {
      const { actor, dm, ask } = await setup('chronicle')
      const topic = await post(dm, actor, 'Atlas')
      const replies = Array.from({ length: 13 }, (_, i) => 'Stop ' + i)
      for (const text of replies) await post(dm, actor, text, topic)
      steps.push(search, first)
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(result(bodies[2]!)).toEqual({ messages: ['Atlas', ...replies.slice(-11)].map(text => ({ kind: 'person', text })) })
      for (const text of ['Earlier', 'Later', 'Latest']) await post(dm, actor, text.padEnd(3500, '.'), topic)
      steps.push(search, first)
      expect(await ask()).toMatchObject({ status: 'done' })
      const { messages } = result(bodies[5]!)
      expect(messages[0]).toEqual({ kind: 'person', text: 'Atlas' })
      expect(messages.at(-1)).toEqual({ kind: 'person', text: 'Latest'.padEnd(3500, '.') })
      expect(messages.map((m: { text: string }) => m.text).join('').length).toBeLessThanOrEqual(8000)
    })

    it('limits the offer to the first round, a routine included, and refuses a slot outside this search', async () => {
      const { actor, dm, agent, ask } = await setup('navigator', 'read')
      const threadId = await post(dm, actor, 'Atlas')
      await post(dm, actor, 'North', threadId)
      await post(dm, actor, 'Atlas without replies')
      await ask({ threadId })
      expect(names(bodies[0]!)).not.toContain('search_threads')
      steps.push(search, () => read('read_thread', { thread: '2' }))
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(result(bodies[2]!)).toEqual({ threads: [{ thread: '1', root: 'Atlas', last: 'The final answer' }] })
      expect(result(bodies[3]!)).toEqual({ available: false })
      expect(names(bodies[3]!)).toEqual([])
      steps.push(() => read('wiki_index'))
      await ask()
      expect(names(bodies[5]!)).not.toContain('search_threads')
      const routine = await new PostgresRoutines(pool).save(actor, {
        name: 'Atlas review', agentId: agent.id, conversationId: dm, prompt: 'Review the route', schedule: { days: [1], time: '09:00' }, enabled: false
      })
      await server.chat.runRoutine({ id: actor }, routine.id)
      await server.replies.idle()
      steps.push(first)
      const failed = await ask()
      expect(failed).toMatchObject({ status: 'failed', reason: 'incomplete' })
      await server.replies.retry(actor, failed.id)
      await server.replies.idle()
      expect(bodies).toHaveLength(9)
      expect(names(bodies[7]!)).toContain('search_threads')
      expect(names(bodies[6]!).toSorted()).toStrictEqual(['search_threads', 'wiki_index', 'wiki_read', 'wiki_search'])
      expect(names(bodies[8]!)).toStrictEqual([])
    })

    it('drops the final answer if a read reply changes even when both previews stay the same', async () => {
      const { actor, dm, ask } = await setup('routecheck')
      const thread = await post(dm, actor, 'Atlas')
      const middle = await post(dm, actor, 'Original route', thread)
      await post(dm, actor, 'End of route', thread)
      steps.push(search, first, async () => {
        await pool.query('UPDATE messages SET text = $2 WHERE id = $1', [middle, 'Updated route'])
        return answer
      })
      expect(await ask()).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
      expect(result(bodies[2]!).messages[1]).toEqual({ kind: 'person', text: 'Original route' })
    })

    it('protects a new closed-channel reader both during publication and on later searches by an older member', async () => {
      const { actor, agent, ask } = await setup('pathfinder')
      const id = await new PostgresChannels(pool, server.chat).createChannel({ id: owner }, { name: 'routes', people: [actor], agentIds: [agent.id] })
      const request = { conversationId: id, text: '@pathfinder find the route' }
      const old = await post(id, owner, 'Atlas before entry')
      await post(id, actor, 'Old directions', old)
      steps.push(search, first, async () => {
        await server.chat.setChannelPeople({ id: owner }, { id, people: [owner, actor, FIXTURE.member] })
        return answer
      })
      expect(await ask(request)).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
      expect(result(bodies[2]!)).toEqual({ messages: [{ kind: 'person', text: 'Atlas before entry' }, { kind: 'person', text: 'Old directions' }] })
      await post(id, actor, 'Atlas after entry, old root', old)
      expect(await ask(request)).toMatchObject({ status: 'done' })
      expect(names(bodies[3]!)).not.toContain('search_threads')
      await post(id, owner, 'Atlas public directions', await post(id, actor, 'Shared map'))
      steps.push(search, first)
      expect(await ask(request)).toMatchObject({ status: 'done' })
      expect(result(bodies[5]!)).toEqual({ threads: [{ thread: '1', root: 'Shared map', last: 'Atlas public directions' }] })
      expect(result(bodies[6]!)).toEqual({ messages: [{ kind: 'person', text: 'Shared map' }, { kind: 'person', text: 'Atlas public directions' }] })
    })
  })

  describe('search_memories', () => {
    const coupon = 'O cupom da campanha é ZEBRA'
    const search = () => read('search_memories', { query: 'cupom campanha' })
    async function withNotes(handle: string) {
      const site = await setup(handle, 'read')
      let id = ''
      const notes = new PersonalMemories(pool, event => { if (event.type === 'memory') id = event.memory.id })
      const now = Date.now()
      const add = async (text: string, age = 100, who = site.actor) => {
        await notes.save(who, { op: 'add', scope: 'me', text }, now - age)
        return id
      }
      const fill = async () => {
        // Two newer notes use exactly the prompt budget, including the newline per note.
        const ids: string[] = []
        for (const i of [1, 2]) ids.push(await add(`Current reference ${i}`.padEnd(MEMORY_PROMPT_BUDGET / 2 - 1, '.'), i))
        return ids
      }
      return { ...site, notes, add, fill }
    }

    it('keeps a small collection in the prompt and refuses an unoffered search', async () => {
      const { add, ask } = await withNotes('notebook')
      await add(coupon)
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(JSON.stringify(bodies[0])).toContain(coupon)
      expect(names(bodies[0]!)).not.toContain('search_memories')
      steps.push(search)
      expect(await ask()).toMatchObject({ status: 'failed', reason: 'incomplete' })
      expect(bodies).toHaveLength(2)
    })

    it('finds only the caller’s older active notes and ends tool use after the search', async () => {
      const { actor, notes, add, fill, ask } = await withNotes('recall')
      await add(coupon)
      await add('Cupom campanha hidden-iris', 50, owner)
      await add('Cupom campanha expired-iris', (STALE_DAYS + 1) * 86_400_000)
      const forgotten = await add('Cupom campanha forgotten-iris')
      await notes.save(actor, { op: 'forget', id: forgotten }, Date.now())
      await fill()
      steps.push(search)
      const reply = await ask()
      expect(reply.status).toBe('done')
      expect(bodies).toHaveLength(2)
      expect(names(bodies[0]!)).toEqual(expect.arrayContaining(['search_memories', 'wiki_index']))
      expect(JSON.stringify(bodies[0])).toContain('Current reference')
      expect(JSON.stringify(bodies[0])).not.toContain('ZEBRA')
      expect(result(bodies[1]!)).toEqual({ notes: [coupon] })
      expect(names(bodies[1]!)).toEqual([])
      expect(JSON.stringify(bodies)).not.toMatch(/hidden-iris|expired-iris|forgotten-iris/)
      const { rows } = await pool.query('SELECT tool, status FROM reply_receipts WHERE reply_id = $1 ORDER BY round', [reply.id])
      expect(rows).toEqual([{ tool: 'search_memories', status: 'ok' }, { tool: null, status: 'ok' }])
    })

    it('sends whole matches up to the text budget and returns no identifiers', async () => {
      const { add, fill, ask } = await withNotes('clerk')
      const first = coupon.padEnd(4000, '.')
      const second = coupon.padEnd(4000, '!')
      await add(first, 10)
      await add(second, 11)
      await add(coupon.padEnd(4000, '?'), 12)
      await fill()
      steps.push(search)
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(result(bodies[1]!)).toEqual({ notes: [first, second] })
    })

    it('returns at most five matches outside the prompt and offers search only on the first round', async () => {
      const { add, fill, ask } = await withNotes('researcher')
      const matches = ['azul', 'verde', 'rosa', 'roxo', 'cinza', 'preto'].map(color => 'Cupom campanha ' + color)
      for (const [i, text] of matches.entries()) await add(text, 20 + i)
      await fill()
      await add('Cupom campanha atual', 0)
      steps.push(search)
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(JSON.stringify(bodies[0])).toContain('Cupom campanha atual')
      expect(result(bodies[1]!)).toEqual({ notes: matches.slice(0, 5) })
      steps.push(() => read('wiki_index'))
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(names(bodies[2]!)).toContain('search_memories')
      expect(names(bodies[3]!)).not.toContain('search_memories')
    })

    it('does not offer personal search in a channel, thread, routine or retry', async () => {
      const { actor, dm, agent, add, fill, ask } = await withNotes('plannerbot')
      await add(coupon)
      await fill()
      const first = await ask()
      expect(first.status).toBe('done')
      expect(names(bodies[0]!)).toContain('search_memories')
      expect(await ask({ threadId: first.answer_id })).toMatchObject({ status: 'done' })
      expect(await ask({ conversationId: FIXTURE.general, text: '@plannerbot check this' })).toMatchObject({ status: 'done' })
      const routine = await new PostgresRoutines(pool).save(actor, {
        name: 'Review', agentId: agent.id, conversationId: dm, prompt: 'Review the plan', schedule: { days: [1], time: '09:00' }, enabled: false
      })
      await server.chat.runRoutine({ id: actor }, routine.id)
      await server.replies.idle()
      steps.push(() => read('unknown_tool'))
      const failed = await ask()
      expect(failed.status).toBe('failed')
      await server.replies.retry(actor, failed.id)
      await server.replies.idle()
      expect(bodies).toHaveLength(6)
      expect(names(bodies[4]!)).toContain('search_memories')
      for (const i of [1, 2, 3, 5]) expect(names(bodies[i]!)).not.toContain('search_memories')
    })

    it('keeps an answer when the caller only confirms the same text', async () => {
      const { actor, notes, add, fill, ask } = await withNotes('confirmcoupon')
      const id = await add(coupon)
      await fill()
      steps.push(search, async () => {
        await notes.save(actor, { op: 'confirm', id }, Date.now())
        return answer
      })
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(result(bodies[1]!)).toEqual({ notes: [coupon] })
    })

    it('keeps an answer when the caller confirms a searched note before the follow-up', async () => {
      const { actor, notes, add, fill, ask } = await withNotes('confirmearly')
      const id = await add(coupon)
      await fill()
      // The confirmation lands while the search round is with the provider, before the follow-up is built.
      steps.push(async () => {
        await notes.save(actor, { op: 'confirm', id }, Date.now())
        return search()
      })
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(result(bodies[1]!)).toEqual({ notes: [coupon] })
      expect(JSON.stringify(bodies[1])).toContain('Current reference 2')
    })

    it.each([
      ['edits a note in the prompt', (ids: Ids) => ({ op: 'edit', id: ids.prompt, text: 'Changed reference' }) as const],
      ['forgets a note in the prompt', (ids: Ids) => ({ op: 'forget', id: ids.prompt }) as const],
      ['forgets the searched note', (ids: Ids) => ({ op: 'forget', id: ids.searched }) as const]
    ])('discards an answer when the caller %s before the follow-up', async (_, change) => {
      const { actor, notes, add, fill, ask } = await withNotes('early' + (++serial))
      const searched = await add(coupon)
      const [prompt] = await fill()
      steps.push(async () => {
        await notes.save(actor, change({ prompt: prompt!, searched }), Date.now())
        return search()
      })
      expect(await ask()).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
      expect(bodies).toHaveLength(1)
    })

    // A calling message at the input limit leaves room for only the newer of the two prompt notes.
    const long = 'Please look this up. '.padEnd(AGENT_LIMITS.input, '.')
    it.each([
      ['edits', (id: string) => ({ op: 'edit', id, text: 'Changed reference' }) as const],
      ['forgets', (id: string) => ({ op: 'forget', id }) as const]
    ])('keeps an answer when the caller %s a prompt note that did not fit before the follow-up', async (_, change) => {
      const { actor, notes, add, fill, ask } = await withNotes('unsent' + (++serial))
      await add(coupon)
      const [, unsent] = await fill()
      steps.push(async () => {
        await notes.save(actor, change(unsent!), Date.now())
        return search()
      })
      expect(await ask({ text: long })).toMatchObject({ status: 'done' })
      expect(JSON.stringify(bodies[0])).toContain('Current reference 1')
      expect(JSON.stringify(bodies[0])).not.toContain('Current reference 2')
      expect(result(bodies[1]!)).toEqual({ notes: [coupon] })
    })

    it('still discards an answer when a sent note is edited under a short budget', async () => {
      const { actor, notes, add, fill, ask } = await withNotes('sentshort')
      await add(coupon)
      const [sent] = await fill()
      steps.push(async () => {
        await notes.save(actor, { op: 'edit', id: sent!, text: 'Changed reference' }, Date.now())
        return search()
      })
      expect(await ask({ text: long })).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
      expect(bodies).toHaveLength(1)
    })

    it('offers a prompt note that did not fit to the search', async () => {
      const { add, ask } = await withNotes('unsentfound')
      // Both fit the prompt budget, so nothing else is searchable; only the calling message leaves one out.
      await add('Nota recente'.padEnd(MEMORY_PROMPT_BUDGET / 2 - 1, '.'), 1)
      const unsent = coupon.padEnd(MEMORY_PROMPT_BUDGET / 2 - 1, '.')
      await add(unsent, 2)
      steps.push(search)
      expect(await ask({ text: long })).toMatchObject({ status: 'done' })
      expect(JSON.stringify(bodies[0])).not.toContain('ZEBRA')
      expect(names(bodies[0]!)).toContain('search_memories')
      expect(result(bodies[1]!)).toEqual({ notes: [unsent] })
    })

    it.each(['edit', 'forget'] as const)('discards an answer when the caller chooses to %s a returned note', async op => {
      const { actor, notes, add, fill, ask } = await withNotes('recall' + op)
      const id = await add(coupon)
      await fill()
      steps.push(search, async () => {
        await notes.save(actor, op === 'edit' ? { op, id, text: 'New coupon' } : { op, id }, Date.now())
        return answer
      })
      expect(await ask()).toMatchObject({ status: 'refused', reason: 'revoked', answer_id: null })
      expect(result(bodies[1]!)).toEqual({ notes: [coupon] })
    })
  })

  it('takes the age of notes at the first dispatch but never replays a forgotten note', async () => {
    const { ask, actor } = await setup('assistant', 'read')
    const notes = new PersonalMemories(pool, () => {})
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      await notes.save(actor, { op: 'add', scope: 'me', text: 'temporary preference' }, now - STALE_DAYS * 86_400_000)
      steps.push(() => {
        clock.mockReturnValue(now + 1)
        return read('wiki_index')
      })
      expect(await ask()).toMatchObject({ status: 'done' })
      expect(JSON.stringify(bodies[1])).toContain('temporary preference')
      const { rows } = await pool.query('SELECT id FROM personal_memories WHERE owner=$1', [actor])
      const id = rows[0].id
      await notes.save(actor, { op: 'confirm', id }, Date.now())
      steps.push(async () => {
        await notes.save(actor, { op: 'forget', id }, Date.now())
        return read('wiki_index')
      })
      expect(await ask()).toMatchObject({ status: 'refused', answer_id: null })
      expect(bodies).toHaveLength(3)
    } finally {
      clock.mockRestore()
    }
  })

  it('rechecks names and folders without forwarding a stale search result', async () => {
    const { ask, folder } = await setup('accountant')
    const f = await folder()
    const d = await docs.add(owner, { folderId: f.id, name: 'old.txt', data: data('alder wood') })
    const branch = (await docs.saveFolder(owner, { parentId: f.id, name: 'Original label', rule: '' })).value
    steps.push(() => read('docs_search', { query: 'alder', folder: f.id }), async () => {
      await docs.rename(owner, d.id, 'updated.txt')
      return read('docs_read', { document: d.id })
    })
    expect(await ask()).toMatchObject({ status: 'refused', answer_id: null })
    expect(bodies).toHaveLength(2)
    steps.push(() => read('docs_list', { folder: f.id }), async () => {
      await docs.saveFolder(owner, { id: branch.id, parentId: f.id, name: 'Changed label', rule: '' })
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'refused', answer_id: null })
    expect(result(bodies.at(-1)!).folders).toEqual([{ id: branch.id, name: 'Original label', path: f.name + '/Original label', fileCount: 0 }])
    steps.push(() => read('docs_read', { document: d.id }), async () => {
      await docs.trash(owner, d.id)
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'refused', answer_id: null })
  })

  it('aborts a follow-up and discards a late answer', async () => {
    const { actor, ask } = await setup('consultant', 'read')
    let aborted = false
    steps.push(() => read('wiki_index'), async signal => {
      const { rows } = await pool.query("SELECT id FROM agent_replies WHERE requested_by = $1 AND status = 'running'", [actor])
      await server.replies.cancel(actor, rows[0].id)
      aborted = signal.aborted
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'cancelled', answer_id: null })
    expect(aborted).toBe(true)
    expect(bodies).toHaveLength(2)
  })

  it('refuses an unoffered call, and calls that share an id, without forwarding their results', async () => {
    const { ask } = await setup('scribe', 'read')
    const twice = read('wiki_index')
    steps.push(() => read('docs_list', { folder: null }), () => [twice, twice])
    for (let i = 0; i < 2; i++) expect(await ask()).toMatchObject({ status: 'failed', reason: 'incomplete' })
    expect(bodies).toHaveLength(2)
  })
})
