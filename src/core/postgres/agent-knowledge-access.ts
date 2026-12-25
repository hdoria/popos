import type { AgentOf, Who } from '../../shared/doc-access'
import { agentMayFor, effectiveAccess } from '../../shared/doc-access'
import type { DocFolder, DocStatus } from '../../shared/docs'

// The server builds this audience under the conversation lock. In a channel
// even a single reader must never act as a DM, nor an empty list as a routine.
export type KnowledgeAudience = { kind: 'dm'; personal: boolean } | { kind: 'channel'; readers: Who[] }
type Folder = Pick<DocFolder, 'id' | 'parentId' | 'access' | 'privateTo'>

export function canReadFolder(actor: Who, agent: AgentOf, audience: KnowledgeAudience, folders: Folder[], id: string): boolean {
  if (audience.kind === 'channel' && !audience.readers.some(p => p.id === actor.id)) return false
  const { access, privateTo } = effectiveAccess(folders, id)
  if (privateTo && (audience.kind !== 'dm' || !audience.personal || privateTo !== actor.id)) return false
  const requester = audience.kind === 'channel' ? audience.readers : actor
  // Resolve inheritance once for the whole audience. Otherwise each reader
  // walks the same tree again while the conversation is locked.
  const resolved = { id, parentId: null, access, privateTo }
  return agentMayFor(agent, [], requester, [resolved], id, 'read')
}

// A pending file must not match a search by words found only in the pending
// revision. Join a prior revision only if it is visible in this scope.
export function readableVersion(doc: { version: number; status: DocStatus | null; officialVersion: number | null; trashedAt: number | null }): number | undefined {
  if (doc.trashedAt !== null) return
  if (doc.status === null) return doc.version
  const n = doc.officialVersion
  if (!n || n < 1) return
  if (doc.status === 'official') return n === doc.version ? n : undefined
  return n < doc.version ? n : undefined
}
