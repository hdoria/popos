// The PostgreSQL server shares the reference core's rules, without depending on SQLite
// for either code or types. Follow re-exports and intermediate imports as well.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as access from '../src/core/access-policy'
import * as jobs from '../src/core/jobs'
import * as jobGoal from '../src/core/job-goal'
import * as search from '../src/core/message-search'
import { snippetOf } from '../src/core/message-snippet'
import * as people from '../src/core/people'
import * as rules from '../src/core/people-rules'
import type { Person } from '../src/shared/types'

const ROOT = resolve(__dirname, '..')
const LEGACY = ['src/core/db.ts', 'src/core/people.ts', 'src/core/jobs.ts'].map((f) => join(ROOT, f))
const SQLITE = ['wiki.ts', 'docs-db.ts', 'whatsapp/store.ts'].map(f => join(ROOT, 'src/core', f))
const NEUTRAL = ['src/core/people-rules.ts', 'src/core/job-goal.ts', 'src/core/message-snippet.ts'].map((f) => join(ROOT, f))

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : /\.tsx?$/.test(d.name) ? [join(dir, d.name)] : []))

function resolveImport(from: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined
  const base = resolve(dirname(from), spec)
  for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) if (statSync(c, { throwIfNoEntry: false })?.isFile()) return c
  return undefined
}

// Include type-only imports, re-exports, side effects and literal dynamic imports.
const STATIC = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:(?:[\w$]+\s*,\s*)?(?:\{[^}]*\}|[^'";{}]*?)\s+from\s+)?['"]([^'"]+)['"]/g
const DYNAMIC = /import\(\s*['"]([^'"]+)['"]\s*\)/g
function importsOf(file: string): string[] {
  const src = readFileSync(file, 'utf8')
  const out: string[] = []
  for (const match of [...src.matchAll(STATIC), ...src.matchAll(DYNAMIC)]) {
    const to = resolveImport(file, match[1]!)
    if (to) out.push(to)
  }
  return out
}

// Breadth first, so failures show a shortest chain to each legacy module.
function chainsTo(targets: string[], starts: string[]): string[] {
  const from = new Map<string, string | undefined>(starts.map((s) => [s, undefined]))
  const queue = [...starts]
  const found: string[] = []
  while (queue.length) {
    const file = queue.shift()!
    if (targets.includes(file)) {
      const chain: string[] = []
      for (let at: string | undefined = file; at; at = from.get(at)) chain.unshift(relative(ROOT, at))
      found.push(chain.join(' -> '))
      continue
    }
    for (const to of importsOf(file)) if (!from.has(to)) (from.set(to, file), queue.push(to))
  }
  return found
}

const SERVER = [...files(join(ROOT, 'src/core/postgres')), ...files(join(ROOT, 'src/server'))]

describe('the PostgreSQL server and the SQLite core', () => {
  it('detects both runtime and type imports in the legacy core', () => {
    const runner = join(ROOT, 'src/core/runs.ts')
    const paths = chainsTo(LEGACY, [runner])
    for (const file of LEGACY) expect(paths).toContain(`${relative(ROOT, runner)} -> ${relative(ROOT, file)}`)
  })

  it('keeps the server independent of the local stores, people and jobs, even through types', () => {
    expect(chainsTo([...LEGACY, ...SQLITE], SERVER)).toEqual([])
  })

  it('keeps the shared rules independent of the SQLite core', () => {
    expect(chainsTo([...LEGACY, ...SQLITE], NEUTRAL)).toEqual([])
  })

  it('keeps ZIP handling and the legacy restore warning independent of local stores', () => {
    const paths = ['src/core/restore-pending.ts', 'src/core/zip-write.ts', 'test/zip-write.test.ts'].map(f => join(ROOT, f))
    expect(chainsTo([...LEGACY, ...SQLITE], paths)).toEqual([])
  })

  it('keeps the pairing and phone tests independent of the legacy stores', () => {
    const paths = ['pair', 'home-link', 'postgres-pair-link', 'postgres-devices'].map(name => join(ROOT, 'test', name + '.test.ts'))
    expect(chainsTo([...LEGACY, ...SQLITE], paths)).toEqual([])
  })

  it('keeps WhatsApp rules and adapters independent of the local stores', () => {
    const modules = ['tools', 'wire', 'media', 'cloud', 'link', 'qr', 'store-types']
    const paths = modules.map(name => join(ROOT, 'src/core/whatsapp', name + '.ts'))
    paths.push(join(ROOT, 'test/whatsapp-rules.test.ts'))
    expect(chainsTo([...LEGACY, ...SQLITE], paths)).toEqual([])
  })

  it('hands the same functions on from the old modules, so there is one rule and not two', () => {
    for (const name of ['channelEditError', 'cleanName', 'dmOwner', 'hashSecret', 'mayEditChannel', 'nameKey', 'nameLongError', 'nameTakenError', 'newInviteCode', 'newKey', 'personHandles', 'stripInvisible'] as const)
      expect(people[name], name).toBe(rules[name])
    expect(people.INVITE_DAYS).toBe(rules.INVITE_DAYS)
    expect(people.MAX_NAME).toBe(rules.MAX_NAME)
    expect(jobs.withoutGoal).toBe(jobGoal.withoutGoal)
    expect(access.accessVisibleTo).toBe(rules.accessVisibleTo)
    expect(access.peopleFor).toBe(rules.peopleFor)
    expect(search.snippetOf).toBe(snippetOf)
  })

  it('only shows access settings and sign-in email details to the person, an admin or the owner', () => {
    const person: Person = { id: 'm', name: 'Lia Exemplo', about: '', role: 'member' }
    const email = { email: 'lia@example.com', emailBy: 'admin', emailAt: 123 }
    const access = { mode: 'picked' as const, sectors: [], agents: [], channels: ['c'] }
    const other = { id: 'p', role: 'member' } as const
    for (const profile of [{ ...person, access }, { ...person, access, sees: { ...access, agents: ['a'] } }, { ...person, ...email }, { ...person, ...email, access }]) {
      expect(rules.peopleFor(other, [profile])).toStrictEqual([person])
      for (const viewer of [person, { ...other, role: 'admin' }, { ...other, role: 'owner' }] as const)
        expect(rules.peopleFor(viewer, [profile])).toStrictEqual([profile])
    }
  })

  it('answers as before for made-up people', () => {
    const owner = 'p-owner'
    const lia = { id: 'p-lia', name: 'Lia Exemplo', role: 'member' } as Parameters<typeof rules.mayEditChannel>[0]
    const admin = { ...lia, id: 'p-ana', role: 'admin' } as typeof lia
    expect(rules.nameKey('Lіa  Exemplo')).toBe(rules.nameKey('lia exemplo')) // a Cyrillic "і"
    expect(rules.cleanName(' Lia\u200b  Exemplo ')).toBe('Lia Exemplo')
    expect(rules.personHandles(lia)).toEqual({ first: 'lia', full: 'liaexemplo' })
    expect(rules.dmOwner({ kind: 'dm' }, owner)).toBe(owner)
    expect(rules.dmOwner({ kind: 'channel' }, owner)).toBeUndefined()
    expect(rules.mayEditChannel(lia, { kind: 'channel', createdBy: lia.id }, owner)).toBe(true)
    expect(rules.mayEditChannel(lia, { kind: 'channel', createdBy: owner }, owner)).toBe(false)
    expect(rules.mayEditChannel(admin, { kind: 'channel', createdBy: owner }, owner)).toBe(true)
    expect(rules.hashSecret('p_example')).toBe(rules.hashSecret('p_example'))
    expect(rules.newKey()).toMatch(/^p_[A-Za-z0-9_-]{43}$/)
    expect(jobGoal.withoutGoal('/objetivo  fechar o relatório ')).toBe('fechar o relatório')
    expect(jobGoal.withoutGoal('só uma mensagem')).toBe('só uma mensagem')
  })
})
