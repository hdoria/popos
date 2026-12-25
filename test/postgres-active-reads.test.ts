// Whether someone has access is one stored column, people.active: neither removed nor suspended
// (docs/adr/0009-conta-suspensa.md). A check that reads removed_at alone lets a suspended account through. This parses
// the source and fails on any read of removed_at outside the places that ask who left, not who may.
import { parse } from '@babel/parser'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..')

// How many places read or write it, and why someone suspended counts there. A new one needs a reason too.
const ALLOWED: Record<string, { reads: number; why: string }> = {
  'src/core/postgres/administration.ts': { reads: 2, why: 'targetOf tells a removed person from a suspended one; endAccess writes the removal' },
  'src/core/postgres/agent-knowledge.ts': { reads: 1, why: 'who an answer is for: someone suspended comes back to read it, so they still narrow what it may use' },
  'src/core/postgres/agent-memories.ts': { reads: 1, why: 'who an answer with a memory is for, as in agent-knowledge' },
  'src/core/postgres/browser-setups.ts': { reads: 1, why: 'someone who is only suspended stays on the list, and may use nothing' },
  'src/core/postgres/channel-keeper.ts': { reads: 1, why: 'a keeper who is only suspended keeps the channel' },
  'src/core/postgres/channel-summaries.ts': { reads: 2, why: 'who a summary is for, as in agent-knowledge' },
  'src/core/postgres/document-access.ts': { reads: 1, why: "the names on a folder's own access; the one who acts is checked before" },
  'src/core/postgres/message-readers.ts': { reads: 1, why: 'who a file is for, as in agent-knowledge' },
  'src/core/postgres/people.ts': { reads: 1, why: 'answers a key with the removal it met' },
  'src/core/postgres/person-purge.ts': { reads: 1, why: 'only someone removed has their content erased' },
  'src/core/postgres/restore.ts': { reads: 2, why: 'takes away again the removals the copy did not hold' },
  'src/core/postgres/standing.ts': { reads: 1, why: 'the external list tells removed from suspended' },
  'src/core/postgres/team-history.ts': { reads: 4, why: 'names people in the record of changes' },
  'src/core/postgres/thread-lookups.ts': { reads: 1, why: 'who a reply is for, as in agent-knowledge' },
  'src/core/postgres/thread-summaries.ts': { reads: 1, why: 'who a summary is for, as in agent-knowledge' },
  'src/core/postgres/wiki-messages.ts': { reads: 1, why: 'who already reads a message, before the wiki shows it to all' },
  'src/server/postgres-mode.ts': { reads: 1, why: 'tells the operator which of the two it is, and refuses both' },
  'ops/new-client.ts': { reads: 1, why: 'counts the owner, whom nobody suspends' }
}

type Node = { type: string; start: number; end: number; loc: { start: { line: number } } } & Record<string, unknown>
const isNode = (v: unknown): v is Node => !!v && typeof v === 'object' && typeof (v as Node).type === 'string'

function reads(source: string): string[] {
  const found: string[] = []
  const walk = (node: Node): void => {
    const text = node.type === 'StringLiteral' ? (node['value'] as string) : node.type === 'TemplateElement' ? (node['value'] as { raw: string }).raw : undefined
    for (const line of text?.replace(/--.*$/gm, '').split('\n') ?? []) if (/\bremoved_at\b/.test(line)) found.push(`${node.loc.start.line}: ${line.trim()}`)
    if (node.type === 'MemberExpression' && isNode(node['property']) && node['property']['name'] === 'removedAt' && /^people(Table)?$/.test(source.slice((node['object'] as Node).start, (node['object'] as Node).end))) found.push(`${node.loc.start.line}: ${source.slice(node.start, node.end)}`)
    for (const child of Object.values(node)) for (const n of Array.isArray(child) ? child : [child]) if (isNode(n)) walk(n)
  }
  walk(parse(source, { sourceType: 'module', plugins: ['typescript'] }).program as unknown as Node)
  return found
}

const sources = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true }).filter((e) => e.isFile() && /\.ts$/.test(e.name)).map((e) => join(e.parentPath, e.name))

// The tables' own definitions, which hold the column rather than ask it.
const DEFINITIONS = new Set(['src/core/postgres/schema.ts', 'src/core/postgres/people-schema.ts'])

describe('whether someone has access on PostgreSQL', () => {
  it('is read from people.active outside the places that ask who left', () => {
    const found = Object.fromEntries(
      [...sources('src/core/postgres'), ...sources('src/server'), ...sources('ops')]
        .map((path) => [relative(ROOT, path).replaceAll('\\', '/'), reads(readFileSync(path, 'utf8'))] as const)
        .filter(([path, all]) => all.length && !DEFINITIONS.has(path))
    )
    const unexpected = Object.entries(found).filter(([path, all]) => all.length !== ALLOWED[path]?.reads).map(([path, all]) => `${path} (${all.length}):\n  ${all.join('\n  ')}`)
    expect(unexpected.join('\n'), 'read people.active instead, or say here why someone suspended counts').toBe('')
    expect(Object.keys(ALLOWED).filter((path) => !found[path]), 'no longer read it').toEqual([])
  })

  it('notices a query and a Drizzle condition, and not a comment', () => {
    expect(reads("const a = 'SELECT 1 FROM people WHERE removed_at IS NULL'")).toHaveLength(1)
    expect(reads('const a = `SELECT 1\n  FROM people p\n  WHERE p.id = ${id} AND p.removed_at IS NULL`')).toHaveLength(1)
    expect(reads('db.select().from(people).where(isNull(people.removedAt))')).toHaveLength(1)
    expect(reads('// removed_at\nconst a = `SELECT 1 -- removed_at\n`')).toHaveLength(0)
  })
})
