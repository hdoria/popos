// What someone sees is their stored selection plus what their teams give (docs/adr/0008-acesso-efetivo-das-equipes.md).
// Only the database adds the two, in effective_access, so code that reads people.access by itself forgets teams. This
// parses the source and fails on any such read outside the files that edit the stored selection.
import { parse } from '@babel/parser'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..')

// Who may read or write the stored selection, how many times, and why. A new read here needs a reason too.
const ALLOWED: Record<string, { reads: number; why: string }> = {
  'src/core/postgres/administration.ts': { reads: 4, why: 'edits the selection, and says whether someone has one' },
  'src/core/postgres/agent-transfer.ts': { reads: 1, why: 'adds the agents someone brings in to their own selection' },
  'src/core/postgres/channels.ts': { reads: 1, why: 'adds the channel someone makes to their own selection' },
  'src/core/postgres/member-access.ts': { reads: 1, why: 'accessNow, which passes it to effective_access' },
  'src/core/postgres/opening.ts': { reads: 1, why: 'the roster whoever edits the selection reads' },
  'src/core/postgres/people.ts': { reads: 1, why: 'a join writes the selection of its invite' },
  'src/core/postgres/person-purge.ts': { reads: 1, why: 'erases the selection of someone gone' },
  'src/core/postgres/restore.ts': { reads: 1, why: 'narrows the selection of a restored copy; teams are cut apart' },
  'src/core/postgres/standing.ts': { reads: 1, why: 'lists the selection and the teams apart, for a restore' },
  'src/core/postgres/teams.ts': { reads: 3, why: 'says which access is direct, picks out who has a selection, and says what is lost without the team' }
}

const PEOPLE = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+(?:public\.)?"?people\b/i

type Node = { type: string; start: number; loc: { start: { line: number } } } & Record<string, unknown>
const isNode = (v: unknown): v is Node => !!v && typeof v === 'object' && typeof (v as Node).type === 'string'

function walk(node: Node, visit: (node: Node) => void): void {
  visit(node)
  for (const child of Object.values(node)) for (const n of Array.isArray(child) ? child : [child]) if (isNode(n)) walk(n, visit)
}

// Each place in a source that reads or writes the column by itself.
function directReads(source: string): string[] {
  const text = (v: unknown): string => (isNode(v) ? source.slice(v.start, v['end'] as number) : '')
  const program = parse(source, { sourceType: 'module', plugins: ['typescript'] }).program as unknown as Node
  const tables = new Set<string>()
  walk(program, (node) => {
    if (node.type === 'ImportDeclaration' && /schema'$/.test(text(node['source']))) {
      for (const s of node['specifiers'] as Node[]) if (text(s['imported']) === 'people') tables.add(text(s['local']))
    }
  })
  // const reader = alias(people, 'reader')
  walk(program, (node) => {
    const init = node['init']
    if (node.type !== 'VariableDeclarator' || !isNode(init) || init.type !== 'CallExpression' || text(init['callee']) !== 'alias') return
    if (tables.has(text((init['arguments'] as Node[])[0]))) tables.add(text(node['id']))
  })
  // The first call of a query, db.select() in db.select().from(a).innerJoin(b), and what it was given.
  const startOf = (call: Node): [string, Node[]] => {
    const on = (call['callee'] as Node)['object']
    return isNode(on) && on.type === 'CallExpression' && isNode(on['callee']) && on['callee'].type === 'MemberExpression'
      ? startOf(on) : [text((call['callee'] as Node)['property']), call['arguments'] as Node[]]
  }
  const found: string[] = []
  walk(program, (node) => {
    const at = (what: string): void => void found.push(`${node.loc.start.line}: ${what}`)
    if (node.type === 'MemberExpression' && /^['"]?access['"]?$/.test(text(node['property'])) && tables.has(text(node['object']))) at(text(node))
    const callee = node['callee']
    if (node.type === 'CallExpression' && text(callee) === 'getTableColumns' && tables.has(text((node['arguments'] as Node[])[0]))) at('every column of people')
    if (node.type === 'CallExpression' && isNode(callee) && callee.type === 'MemberExpression' && isNode(callee['object'])) {
      const [method, on, arg] = [text(callee['property']), callee['object'], text((node['arguments'] as Node[])[0])]
      const onArgs = (on['arguments'] ?? []) as Node[]
      const [first, args] = startOf(node)
      if (/^(from|\w*[jJ]oin)$/.test(method!) && tables.has(arg!) && first === 'select' && !args.length) at('select() from people')
      if (method === 'returning' && !arg && args.some((a) => tables.has(text(a)))) at('returning() from people')
      if (method === 'set' && /\.update$/.test(text(on['callee'])) && tables.has(text(onArgs[0])) && /\baccess\b/.test(arg)) at('update people set access')
    }
    if ((node.type === 'StringLiteral' || node.type === 'TemplateLiteral') && PEOPLE.test(text(node))) {
      const rest = text(node).replace(/--.*$/gm, '').replace(/(?:effective_access|access_in)\([^)]*\)/gi, '').replace(/\s+AS\s+access\b/gi, '')
      if (/\baccess\b/i.test(rest)) at('SQL reads people.access')
      else if (/(?:SELECT|RETURNING)\s+(?:\w+\.)?\*/i.test(rest)) at('SQL reads every column of people')
    }
  })
  return found
}

const sources = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && /\.ts$/.test(e.name))
    .map((e) => join(e.parentPath, e.name))

describe('reading what someone sees on PostgreSQL', () => {
  it('goes through effective_access outside the files that edit the stored selection', () => {
    const found = Object.fromEntries(
      [...sources('src/core/postgres'), ...sources('src/server')]
        .map((path) => [relative(ROOT, path).replaceAll('\\', '/'), directReads(readFileSync(path, 'utf8'))] as const)
        .filter(([, reads]) => reads.length)
    )
    const tooMany = Object.entries(found).filter(([path, reads]) => reads.length !== (ALLOWED[path]?.reads ?? 0))
    expect(tooMany, 'read effective_access(id, access) or accessNow, so that teams count').toEqual([])
    expect(Object.keys(found).sort()).toEqual(Object.keys(ALLOWED).sort())
  })

  it('notices each way of reading it alone', () => {
    const drizzle = "import { people as who } from './schema'\n"
    for (const source of [
      "c.query('SELECT id, access FROM people WHERE id = $1')",
      'c.query(`SELECT p.access FROM messages m JOIN people p ON p.id = m.author_id`)',
      'c.query(`SELECT ${COLUMNS} FROM people p WHERE p.access IS NULL`)',
      "c.query('SELECT p.access AS access FROM people p')",
      "c.query('SELECT * FROM people')",
      "c.query('UPDATE people SET role = $1 RETURNING *')",
      'c.query(`SELECT effective_access(id, access) AS access, access AS stored FROM people`)',
      `${drizzle}db.select({ access: who.access }).from(who)`,
      `${drizzle}const reader = alias(who, 'reader'); sql\`\${reader.access}\``,
      `${drizzle}db.select().from(who)`,
      `${drizzle}db.select().from(messages).innerJoin(who, eq(who.id, messages.authorId))`,
      `${drizzle}db.update(who).set({ name }).where(eq(who.id, id)).returning()`,
      `${drizzle}db.select(getTableColumns(who)).from(who)`,
      `${drizzle}const a = who['access']`,
      `${drizzle}db.update(who).set({ access: null })`
    ]) expect(directReads(source), source).not.toEqual([])
    for (const source of [
      "c.query('SELECT id, effective_access(id, access) AS access FROM people')",
      "c.query('SELECT CASE WHEN id = $1 THEN effective_access(id, access) ELSE access_in(id, access, $2) END AS access FROM people')",
      "c.query('SELECT access FROM invites')",
      "c.query('SELECT id, name FROM people')",
      "// SELECT access FROM people\nconst a = person.access",
      `${drizzle}db.select({ id: who.id }).from(who)`,
      `${drizzle}db.update(who).set({ name }).returning({ id: who.id })`
    ]) expect(directReads(source), source).toEqual([])
  })
})
