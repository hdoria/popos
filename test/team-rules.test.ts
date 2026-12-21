import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { transcriptBlocks } from '../src/core/context'
import { relocating } from '../src/core/engines/relocate'
import type { Engine, Turn } from '../src/core/engines/types'
import { mentionedPeople } from '../src/core/people'
import { routerPrompt } from '../src/core/router'
import { Doors, signIn } from '../src/server/guard'
import { setLang } from '../src/shared/lang'
import type { Agent, Message, Person } from '../src/shared/types'
import { testDir } from './helpers/temp'

const dir = (): string => testDir('tucano-round2-')
const agent = (id: string, handle: string, extra: Partial<Agent> = {}): Agent => ({ id, name: handle[0]!.toUpperCase() + handle.slice(1), handle, role: '', color: 'sky', instructions: '', modelId: 'sonnet', effort: 'low', limit: 1_000_000, used: 0, grants: {}, memory: 'auto', computer: false, archived: false, ...extra })

afterEach(() => setLang('pt'))

describe('8. signing in on a server', () => {
  const bia: Person = { id: 'bia', name: 'Bia', role: 'member', about: '' }
  const KEY = `p_${'a'.repeat(43)}`
  const DEAD = `p_${'d'.repeat(43)}`
  const lookup = async (key: string): Promise<{ person?: Person; removed?: boolean } | undefined> => (key === KEY ? { person: bia } : key === DEAD ? { removed: true } : undefined)

  it("a removed person's dead key is signed out, never a guess: it can't lock anyone out", async () => {
    const doors = new Doors()
    for (let i = 0; i < 50; i++) expect((await signIn({ cookie: DEAD, ip: '1.1.1.1', doors, lookup })).status).toBe('removed')
    expect(doors.blocked('signin', '1.1.1.1')).toBe(false)
    expect((await signIn({ cookie: KEY, ip: '1.1.1.1', doors, lookup })).status).toBe('person')
  })

  it('after many wrong guesses the address waits, but a valid key still opens', async () => {
    const doors = new Doors()
    for (let i = 0; i < 25; i++) await signIn({ cookie: `p_${String(i).padStart(43, 'x')}`, ip: '2.2.2.2', doors, lookup })
    expect(doors.blocked('signin', '2.2.2.2')).toBe(true)
    const at = (o: Partial<Parameters<typeof signIn>[0]>) => signIn({ ip: '2.2.2.2', doors, lookup, ...o })
    expect((await at({ cookie: KEY })).status).toBe('person')
    // Every wrong one, of any kind, gets the same "wait": nothing says which were close. A ?token= link signs no
    // one in: the server has no token.
    for (const o of [{ cookie: `p_${'z'.repeat(43)}` }, { cookie: 'garbage' }, { offered: 'nope' }, { offered: 'the-owner-token-of-32-characters' }, {}]) expect((await at(o)).status).toBe('blocked')
  })

  it('without a block, a wrong key or an offered token is a guess and answers as any other unknown one', async () => {
    const doors = new Doors()
    expect((await signIn({ cookie: 'garbage', ip: '3.3.3.3', doors, lookup })).status).toBe('unauthorized')
    expect((await signIn({ cookie: `p_${'z'.repeat(43)}`, ip: '3.3.3.3', doors, lookup })).status).toBe('unauthorized')
    expect((await signIn({ ip: '3.3.3.3', doors, lookup })).status).toBe('unauthorized')
    expect((await signIn({ offered: 'the-owner-token-of-32-characters', ip: '4.4.4.4', doors, lookup })).status).toBe('unauthorized')
    // An offered token beside a valid key: counted as a guess, and the key still opens.
    expect((await signIn({ offered: 'anything', cookie: KEY, ip: '5.5.5.5', doors, lookup })).status).toBe('person')
  })
})

describe('9. a harness whose binary moved (ENOENT)', () => {
  const turn = (): Turn => ({ model: 'sonnet', effort: 'low', system: 's', prompt: 'p', cwd: dir(), signal: new AbortController().signal })
  // A CLI run like cli.ts's: the binary missing is the spawn's ENOENT, as an error event.
  const cli = (bin: () => string | undefined): Engine => ({
    id: 'claude',
    async *run() {
      const path = bin()
      if (!path || !existsSync(path)) {
        yield { type: 'error', message: `spawn ${path} ENOENT` }
        return
      }
      yield { type: 'text', delta: `ran ${path}` }
    }
  })
  const collect = async (e: Engine): Promise<string[]> => {
    const out: string[] = []
    for await (const ev of e.run(turn())) out.push(ev.type === 'text' ? ev.delta : ev.type === 'error' ? `error: ${ev.message}` : ev.type)
    return out
  }

  it('looks for it again once and runs from where it is now', async () => {
    const moved = join(dir(), 'claude')
    writeFileSync(moved, '')
    let path: string | undefined = '/opt/homebrew/bin/claude-gone'
    let detects = 0
    const e = relocating(cli(() => path), { path: () => path, label: 'Claude Code', redetect: async () => void (detects++, (path = moved)) })
    expect(await collect(e)).toEqual([`ran ${moved}`])
    expect(detects).toBe(1)
    expect(await collect(e)).toEqual([`ran ${moved}`])
    expect(detects).toBe(1) // found: no more looking
  })

  it('an ENOENT in the middle of a run (moved after the check) retries once, after looking again', async () => {
    const moved = join(dir(), 'claude')
    writeFileSync(moved, '')
    let path = moved
    let calls = 0
    const flaky: Engine = { id: 'claude', async *run() { calls++; if (calls === 1) yield { type: 'error', message: `spawn ${path} ENOENT` }; else yield { type: 'text', delta: 'ok' } } }
    let detects = 0
    const e = relocating(flaky, { path: () => path, label: 'Claude Code', redetect: async () => void (detects++, (path = moved)) })
    expect(await collect(e)).toEqual(['ok'])
    expect(detects).toBe(1)
  })

  it('gone for good: says so plainly, once', async () => {
    let detects = 0
    const e = relocating(cli(() => '/nowhere/claude'), { path: () => '/nowhere/claude', label: 'Claude Code', redetect: async () => void detects++ })
    const out = await collect(e)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatch(/^error: Não encontrei o Claude Code em \/nowhere\/claude/)
    expect(detects).toBe(1)
  })

  it('the core wraps every harness with it (desktop and server alike)', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'core', 'index.ts'), 'utf8')
    for (const id of ['claude', 'codex', 'opencode', 'pi', 'antigravity', 'cursor', 'grok']) expect(src).toMatch(new RegExp(`${id}: relocating\\(${id}Engine\\(`))
  })
})

describe('10. routed replies in a busy channel', () => {
  it('the router, with more than one person, knows a greeting or note between people needs no agent; alone it reads as always', () => {
    const m: Message = { id: 'x', conversationId: 'ch', author: { kind: 'person', id: 'owner' }, text: 'bom dia, pessoal', at: 1 }
    const solo = routerPrompt({ messages: [m], agents: [agent('a1', 'leo')], me: 'Ana' })
    expect(solo).not.toMatch(/entre as pessoas/)
    const teamPrompt = routerPrompt({ messages: [m], agents: [agent('a1', 'leo')], me: 'Ana', team: true })
    expect(teamPrompt).toMatch(/Um cumprimento ou recado entre as pessoas/)
  })
})

describe('a routine thread, for one person (16)', () => {
  it('reads "por uma rotina de Edu", word for word as before', () => {
    const lia = agent('a1', 'lia')
    const root: Message = { id: 'r', conversationId: 'd1', author: { kind: 'routine', id: 'rt' }, text: 'Resumo do dia', at: 1, routine: { name: 'Resumo', scheduledAt: 1, late: false } }
    const reply: Message = { id: 'x', conversationId: 'd1', author: { kind: 'person', id: 'owner' }, text: 'e amanhã?', at: 2, threadId: 'r' }
    const { blocks } = transcriptBlocks({ agent: lia, conversation: { id: 'd1', kind: 'dm', name: 'a1', members: ['a1'] }, messages: [root, reply], agents: [lia], me: 'Edu', routineOwner: () => 'Edu', thread: root })
    expect(blocks[0]).toContain('por uma rotina de Edu')
    expect(blocks.join('\n')).not.toContain('=>')
    // A channel's routine has no person: the channel's.
    const ch = transcriptBlocks({ agent: lia, conversation: { id: 'c1', kind: 'channel', name: 'geral', members: ['a1'] }, messages: [root], agents: [lia], me: 'Edu', routineOwner: () => undefined, thread: root })
    expect(ch.blocks[0]).toContain('por uma rotina do canal')
  })
})

describe('calling a person by the whole name (22)', () => {
  it('"@Ana Teste" is Ana Teste and "@Ana" is Ana, when both are here', () => {
    const ana: Person = { id: 'ana', name: 'Ana', role: 'owner', about: '' }
    const anaT: Person = { id: 'anat', name: 'Ana Teste', role: 'member', about: '' }
    const all = [ana, anaT]
    expect(mentionedPeople('@Ana Teste, pode ver?', all, []).map((p) => p.id)).toEqual(['anat'])
    expect(mentionedPeople('oi @ana teste', all, []).map((p) => p.id)).toEqual(['anat'])
    expect(mentionedPeople('@Ana, pode ver?', all, []).map((p) => p.id)).toEqual(['ana'])
    expect(mentionedPeople('@Ana Testes', all, []).map((p) => p.id)).toEqual(['ana'])
    expect(mentionedPeople('@anateste e @Ana', all, []).map((p) => p.id)).toEqual(['anat', 'ana'])
    expect(mentionedPeople('@ana Téste', all, []).map((p) => p.id)).toEqual(['anat'])
  })
})

describe('the wiki and DMs (3)', () => {
  it('the core filters wikiSources/wikiSource by who can see; deleting is the admins\' (or the DM\'s person\'s), checked in the core', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'core', 'index.ts'), 'utf8')
    expect(src).toMatch(/wikiSources: \(_, ctx\) => wikiSourcesFor\(ctx\)/)
    expect(src).toMatch(/if \(people\.canSeeFrom\(ctx\.person, src\.origin\.conversationId\)\) return src/)
    expect(src).toMatch(/if \(!isAdmin\(ctx\.person\) && !theirs\) throw/) // see team-round2-core.test.ts
  })
})

describe("the team's log and DMs (5)", () => {
  it('every routine record in the core goes through it', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'core', 'index.ts'), 'utf8')
    const calls = [...src.matchAll(/record\(ctx, [^\n]*'routine\.[^\n]*/g)].map((m) => m[0])
    expect(calls.length).toBeGreaterThanOrEqual(3)
    for (const c of calls) expect(c).toContain('routineDetail(db,')
  })
})

describe('a question two people answer (21)', () => {
  it('the page keeps what was typed when the answer fails', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'Conversation.tsx'), 'utf8')
    expect(src).toMatch(/answerQuestion\(id, text\.trim\(\)\)\.then\(\n\s+\(\) => setText\(''\),\n\s+\(e: unknown\) => \(setError/)
    expect(src).toContain("{text.trim() && (")
  })
})

describe('what the owner alone sees (23, 24)', () => {
  it("the phone tab and the missions are the owner's", () => {
    const pages = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'Pages.tsx'), 'utf8')
    expect(pages).toContain('const tabs = SETTINGS_TABS(team, admin, owner)')
    expect(pages).toContain("{on('conexoes') && owner && (")
    const structure = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'settings-structure.ts'), 'utf8')
    expect(structure).toMatch(/id: 'connections-phone', page: 'conexoes', .*visible: owner \}/)
    const sidebar = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'Sidebar.tsx'), 'utf8')
    expect(sidebar).toMatch(/const owner = amOwner\(/)
    expect(sidebar).toContain("{owner && settings.onboarding?.done && !settings.onboarding.checklistHidden && serves('updateSettings', 'saveAgent') && <MissionsCard />}")
  })

  it('a locked channel routine says "Me avise" is all a member changes there', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'Routines.tsx'), 'utf8')
    const pt = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'locales', 'pt.json'), 'utf8')) as Record<string, string>
    const id = Object.keys(pt).find((k) => k.startsWith('ui.routines.') && pt[k]!.includes('O que você muda aqui é só o “Me avise”, que vale só pra você.'))
    expect(id).toBeDefined()
    expect(src).toContain(`'${id}'`)
  })
})
