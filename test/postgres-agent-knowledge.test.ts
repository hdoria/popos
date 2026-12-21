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
import { AGENT_LIMITS } from '../src/shared/agents'
import { noAccess } from '../src/shared/docs'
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
const names = (body: Body) => body.tools?.map(t => t.name) ?? []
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

  it('offers only the enabled wiki, follows three reads, then requests text alone', async () => {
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
    expect(names(bodies[2]!)).toEqual(['wiki_index', 'wiki_search', 'wiki_read'])
    expect(result(bodies[3]!)).toContainEqual(expect.objectContaining({ title: 'Building' }))
    expect(result(bodies[4]!)).toMatchObject({ text: 'Meet in the amethyst room\n' })
    expect(names(bodies[4]!)).toEqual([])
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
      expect(names(bodies[4]!)).toEqual([])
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

  it('keeps a listing valid when an unrelated page and file appear, but drops an answer to an edited source', async () => {
    const { ask, folder } = await setup('librarian', 'read')
    const f = await folder()
    await docs.add(owner, { folderId: f.id, name: 'first.txt', data: data('first') })
    await wiki.save(owner, { title: 'Atlas', kind: 'Project', body: 'original' })
    steps.push(() => read('wiki_index'), () => read('docs_list', { folder: f.id }), async () => {
      await wiki.save(owner, { title: 'Other', kind: 'Project', body: 'unrelated' })
      await docs.add(owner, { folderId: f.id, name: 'another.txt', data: data('other') })
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'done' })
    expect(bodies).toHaveLength(3)
    steps.push(() => read('wiki_read', { page: 'Atlas' }), async () => {
      await wiki.save(owner, { title: 'Atlas', kind: 'Project', body: 'changed' })
      return answer
    })
    expect(await ask()).toMatchObject({ status: 'refused', answer_id: null })
    expect(result(bodies.at(-1)!)).toMatchObject({ title: 'Atlas', text: 'original\n' })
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
    expect(result(bodies.at(-1)!).folders).toEqual([{ id: branch.id, name: 'Original label' }])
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

  it('refuses unoffered and parallel calls without forwarding their results', async () => {
    const { ask } = await setup('scribe', 'read')
    steps.push(() => read('docs_list', { folder: null }), () => [read('wiki_index'), read('wiki_index')])
    for (let i = 0; i < 2; i++) expect(await ask()).toMatchObject({ status: 'failed', reason: 'incomplete' })
    expect(bodies).toHaveLength(2)
  })
})
