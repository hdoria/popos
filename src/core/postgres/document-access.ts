// Who sees and who changes what in Documentos on PostgreSQL (docs/postgres-documents.md): the folders one person may
// know about, read in the store's transaction, and the one rule the page also shows (src/shared/doc-access.ts) applied
// to them. Nothing here writes.
//
// A person's world is the team's folders and their own personal ones, never anyone else's: someone else's personal
// folder is not read at all, so no answer built from a world can name it, count it or tell it exists. A team folder's
// access is its own `everyone` and its rows in document_folder_access, or else the nearest folder above that says one;
// only people still here count, and nothing is ever said for an agent or a sector (the server has neither). Whether a
// team folder asks for approval is its own `needs_approval`, followed by every folder under it (document-approvals.ts).
import { createHash } from 'node:crypto'
import { asc, eq, inArray, or } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { effectiveAccess, personMay, visibleFolderIds, type Who } from '../../shared/doc-access'
import { actorOfPerson, OUTSIDE, type DocFolder, type DocLevel, type FolderAccess } from '../../shared/docs'
import type { Person } from '../../shared/types'
import { documentFolderAccess, documentFolders } from './documents-schema'
import { drizzleOn } from './drizzle'

export type FolderRow = typeof documentFolders.$inferSelect

export interface World {
  actor: Person
  // Every team folder and the actor's personal ones, in the contract's form (access as stored, `privateTo` set on a
  // personal one).
  folders: DocFolder[]
  rows: Map<string, FolderRow>
  // Everyone still here, by id, with the role that decides what they may do.
  people: Map<string, Who>
}

// The contract's folder from its row and its access rows (people still here only).
export function folderOf(row: FolderRow, grants: { personId: string; level: DocLevel }[], present: (id: string) => boolean): DocFolder {
  const access: FolderAccess | null = row.ownAccess
    ? { ...(row.everyone ? { everyone: row.everyone } : {}), people: Object.fromEntries(grants.filter((g) => present(g.personId)).map((g) => [g.personId, g.level])), sectors: {}, agents: {} }
    : null
  return {
    id: row.id,
    parentId: row.parentId,
    name: row.name,
    rule: row.rule,
    access,
    privateTo: row.team ? null : row.owner,
    needsApproval: row.team && row.needsApproval,
    createdBy: row.createdBy ? actorOfPerson(row.createdBy) : OUTSIDE,
    createdAt: row.createdAt
  }
}

// What `actor` may know about, read in the transaction of `c`.
export async function loadWorld(c: PoolClient, actor: Person): Promise<World> {
  const db = drizzleOn(c)
  const everyone = (await c.query<{ id: string; role: Who['role'] }>('SELECT id, role FROM people WHERE removed_at IS NULL')).rows
  const people = new Map(everyone.map((p) => [p.id, { id: p.id, role: p.role }]))
  const rows = await db
    .select()
    .from(documentFolders)
    .where(or(eq(documentFolders.team, true), eq(documentFolders.owner, actor.id)))
    .orderBy(asc(documentFolders.createdAt), asc(documentFolders.id))
  const shared = rows.filter((r) => r.ownAccess).map((r) => r.id)
  const grants = shared.length ? await db.select().from(documentFolderAccess).where(inArray(documentFolderAccess.folderId, shared)) : []
  const byFolder = new Map<string, { personId: string; level: DocLevel }[]>()
  for (const g of grants) byFolder.set(g.folderId, [...(byFolder.get(g.folderId) ?? []), { personId: g.personId, level: g.level }])
  const present = (id: string): boolean => people.has(id)
  return { actor, folders: rows.map((r) => folderOf(r, byFolder.get(r.id) ?? [], present)), rows: new Map(rows.map((r) => [r.id, r])), people }
}

export const isAdmin = (p: Pick<Who, 'role'>): boolean => p.role === 'owner' || p.role === 'admin'

// Whether the actor may see (`view`) or change (`edit`) what is in a folder of their world.
export const may = (w: World, folderId: string, need: DocLevel): boolean => personMay(w.actor, w.folders, folderId, need)

// A stale upload dialog must not publish to an audience that has expanded since it opened.
// Hash the membership once per tree and combine it with the effective (possibly inherited) grant.
export function audienceOf(w: World): (folderId: string) => string {
  const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const members = digest([...w.people.values()].map((p) => [p.id, p.role]).sort())
  return (id) => {
    const { access } = effectiveAccess(w.folders, id)
    return digest([members, access.everyone, Object.entries(access.people).sort()])
  }
}

// The folders the actor sees.
export const seen = (w: World): Set<string> => visibleFolderIds(w.actor, w.folders)

// Whether a folder is the team's (not someone's personal one).
export const isTeam = (w: World, folderId: string): boolean => w.rows.get(folderId)?.team === true

// Who sees any of these folders now, among the people still here. A personal folder: its person alone.
export function viewersOf(w: World, folderIds: Iterable<string>): Set<string> {
  const out = new Set<string>()
  for (const id of folderIds) {
    const row = w.rows.get(id)
    if (!row) continue
    if (!row.team) {
      if (row.owner && w.people.has(row.owner)) out.add(row.owner)
      continue
    }
    for (const p of w.people.values()) if (!out.has(p.id) && personMay(p, w.folders, id, 'view')) out.add(p.id)
  }
  return out
}

// The folders of a world under one (itself included).
export function subtree(folders: Pick<DocFolder, 'id' | 'parentId'>[], id: string): Set<string> {
  const out = new Set([id])
  for (let grew = true; grew; ) {
    grew = false
    for (const f of folders) if (f.parentId && out.has(f.parentId) && !out.has(f.id)) (out.add(f.id), (grew = true))
  }
  return out
}

// How deep a folder sits: 0 at the top.
export function depthOf(w: World, folderId: string): number {
  let n = 0
  for (let f = w.rows.get(folderId); f?.parentId && n <= w.rows.size; f = w.rows.get(f.parentId)) n++
  return n
}
