// The PostgreSQL server (src/core/postgres, src/server) never loads the desktop's People service or its jobs:
// the rules both sides read live in people-rules.ts and job-goal.ts, and the old modules hand the same
// functions on rather than keeping copies.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as jobs from '../src/core/jobs'
import * as jobGoal from '../src/core/job-goal'
import * as people from '../src/core/people'
import * as rules from '../src/core/people-rules'

const ROOT = resolve(__dirname, '..')
const LEGACY = ['src/core/people.ts', 'src/core/jobs.ts'].map((f) => join(ROOT, f))
const NEUTRAL = ['src/core/people-rules.ts', 'src/core/job-goal.ts'].map((f) => join(ROOT, f))
const FORBIDDEN_IN_NEUTRAL = ['src/core/people.ts', 'src/core/jobs.ts', 'src/core/db.ts'].map((f) => join(ROOT, f))

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name)) : /\.tsx?$/.test(d.name) ? [join(dir, d.name)] : []))

function resolveImport(from: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined
  const base = resolve(dirname(from), spec)
  for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) if (statSync(c, { throwIfNoEntry: false })?.isFile()) return c
  return undefined
}

// Every relative import and re-export, and whether it is erased at run time (`import type`, or braces of
// `type` names only).
const STATIC = /(?:^|\n)\s*(?:import|export)\s+(type\s+)?(?:(\{[^}]*\}|[^'";{}]*?)\s+from\s+)?['"]([^'"]+)['"]/g
const DYNAMIC = /import\(\s*['"]([^'"]+)['"]\s*\)/g
function importsOf(file: string): { to: string; typeOnly: boolean }[] {
  const src = readFileSync(file, 'utf8')
  const out: { to: string; typeOnly: boolean }[] = []
  for (const m of src.matchAll(STATIC)) {
    const to = resolveImport(file, m[3]!)
    const names = m[2]?.startsWith('{') ? m[2].slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean) : undefined
    if (to) out.push({ to, typeOnly: !!m[1] || (!!names && names.length > 0 && names.every((n) => n.startsWith('type '))) })
  }
  for (const m of src.matchAll(DYNAMIC)) {
    const to = resolveImport(file, m[1]!)
    if (to) out.push({ to, typeOnly: false })
  }
  return out
}

// Breadth first from the server's modules along what loads at run time; the chain to each legacy module found.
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
    for (const { to, typeOnly } of importsOf(file)) if (!typeOnly && !from.has(to)) (from.set(to, file), queue.push(to))
  }
  return found
}

const SERVER = [...files(join(ROOT, 'src/core/postgres')), ...files(join(ROOT, 'src/server'))]

describe('the PostgreSQL server and the legacy people and jobs services', () => {
  it('reads the graph it checks: a legacy module reaches itself, so an empty answer is not a blind walk', () => {
    expect(chainsTo(LEGACY, [join(ROOT, 'src/core/runs.ts')]).length).toBeGreaterThan(0)
  })

  it('loads neither people.ts nor jobs.ts from any module of src/core/postgres or src/server', () => {
    expect(chainsTo(LEGACY, SERVER)).toEqual([])
  })

  it('names neither of them in an import of its own, not even for a type', () => {
    const named = SERVER.flatMap((f) => importsOf(f).filter((i) => LEGACY.includes(i.to)).map((i) => `${relative(ROOT, f)} -> ${relative(ROOT, i.to)}`))
    expect(named).toEqual([])
  })

  it('keeps the shared rules free of the database and of the legacy services', () => {
    for (const file of NEUTRAL) expect(importsOf(file).filter((i) => FORBIDDEN_IN_NEUTRAL.includes(i.to)).map((i) => relative(ROOT, i.to))).toEqual([])
  })

  it('hands the same functions on from the old modules, so there is one rule and not two', () => {
    for (const name of ['channelEditError', 'cleanName', 'dmOwner', 'hashSecret', 'mayEditChannel', 'nameKey', 'nameLongError', 'nameTakenError', 'newInviteCode', 'newKey', 'personHandles', 'stripInvisible'] as const)
      expect(people[name], name).toBe(rules[name])
    expect(people.INVITE_DAYS).toBe(rules.INVITE_DAYS)
    expect(people.MAX_NAME).toBe(rules.MAX_NAME)
    expect(jobs.withoutGoal).toBe(jobGoal.withoutGoal)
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
