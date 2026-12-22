// An explicit question in Documentos uses the person's access, without an agent or a chat audience.
// Each call runs under the caller's shared administration and documents locks.
import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import type { Doc } from '../../shared/docs'
import type { Params } from '../../shared/rpc'
import { presentPerson } from './agents'
import { loadWorld, seen, subtree } from './document-access'
import { docFromRow } from './documents'
import { idOf } from './documents-rules'
import { documents as files } from './documents-schema'
import { drizzleOn } from './drizzle'

type Question = Params<'docAsk'>
export type Excerpt = { doc: Doc; text: string; snippet?: string }
const { data: _data, body, ...metadata } = getTableColumns(files)

// A pending change rules out the entire file, including an earlier official revision.
// A file or folder can only narrow the set the caller may see.
async function scope(c: PoolClient, personId: string, { folderId, docId }: Question, askedAt?: number) {
  if (docId !== undefined && (!idOf(docId) || docId.includes('\0'))) return
  const person = await presentPerson(c, personId, askedAt)
  if (!person) return
  const world = await loadWorld(c, person)
  const visible = seen(world)
  if (folderId !== undefined && !visible.has(folderId)) return
  const folders = folderId === undefined ? visible : subtree(world.folders.filter(f => visible.has(f.id)), folderId)
  if (!folders.size) return
  return and(
    inArray(files.folderId, [...folders]), docId === undefined ? undefined : eq(files.id, docId),
    isNull(files.trashedAt), isNotNull(body),
    or(isNull(files.status), and(eq(files.status, 'official'), eq(files.officialVersion, files.version)))
  )
}

export async function excerpts(c: PoolClient, personId: string, p: Question): Promise<Excerpt[]> {
  // As in the local index, match any of the first twelve word prefixes. Only letters and
  // digits enter the bound pattern, so punctuation cannot change the expression.
  const terms = p.q.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1)
  const words = [...new Set(terms)].slice(0, 12)
  if (!words.length) return []
  const allowed = await scope(c, personId, p)
  if (!allowed) return []
  const pattern = `\\m(${words.join('|')})`
  const matches = (prefix: string) => sql`(${files.name} ~* ${prefix} or ${body} ~* ${prefix})`
  // Prefer files matching more distinct words. Only the chosen windows leave PostgreSQL.
  const score = sql.join(words.map(w => sql`${matches(`\\m${w}`)}::int`), sql` + `)
  const at = sql`regexp_instr(${body}, ${pattern}, 1, 1, 0, 'i')`
  const text = sql<string>`case when ${at} > 0 then substring(${body} from greatest(1, ${at} - 500) for 1500)
    else left(${body}, ${p.docId ? 6000 : 1500}) end`
  const rows = await drizzleOn(c).select({ ...metadata, textless: sql<boolean>`coalesce(${body}, '') = ''`, text, offset: sql<number>`least(500, greatest(0, ${at} - 1))` }).from(files)
    .where(and(allowed, p.docId ? undefined : matches(pattern)))
    .orderBy(desc(score), desc(files.updatedAt), asc(files.id)).limit(6)
  return rows.flatMap(row => {
    const text = row.text.trim()
    if (!text) return []
    // PostgreSQL counts characters. Keep the match in the shorter source preview too.
    const start = Math.max(0, row.offset - 60)
    const snippet = start ? [...row.text].slice(start, start + 220).join('') : undefined
    return [{ doc: docFromRow(row), text, ...(snippet ? { snippet } : {}) }]
  })
}

// Recheck only what the provider saw. A new match, even a better one, is irrelevant.
export async function stillReadable(c: PoolClient, personId: string, p: Question, used: Excerpt[], askedAt?: number): Promise<boolean> {
  if (!used.length) return false
  const allowed = await scope(c, personId, p, askedAt)
  if (!allowed) return false
  const rows = await drizzleOn(c)
    .select({ id: files.id, folderId: files.folderId, version: files.version, name: files.name })
    .from(files).where(and(allowed, inArray(files.id, used.map(({ doc }) => doc.id))))
  return used.every(({ doc }) => rows.some(r =>
    r.id === doc.id && r.folderId === doc.folderId && r.version === doc.version && r.name === doc.name))
}
