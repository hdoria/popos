// Agents that read a team folder in Documentos on PostgreSQL (document-access.ts, 0028_document_agent_access.sql), the
// part that needs no database: a folder's row and its grants become the contract's access with every agent not set
// aside, read by the shared rule (agentMayFor) as stored and inherited by the folders under it; a person is shown only
// the agents they see; a personal folder opens to no agent's grant; and an agent that reads widens a folder's audience.
// Made-up people, agents and folders.
import { describe, expect, it } from 'vitest'
import { audienceOf, folderOf, reachesAgent, shownTo, type FolderRow, type World } from '../src/core/postgres/document-access'
import { agentMayFor } from '../src/shared/doc-access'
import type { DocFolder } from '../src/shared/docs'
import type { Person } from '../src/shared/types'

const row = (id: string, o: Partial<FolderRow> = {}): FolderRow => ({
  id,
  owner: null,
  parentId: null,
  name: id,
  rule: '',
  createdAt: 1,
  team: true,
  ownAccess: true,
  everyone: 'view',
  createdBy: 'dono',
  needsApproval: false,
  allAgents: null,
  ...o
})
const here = (id: string): boolean => ['dono', 'ana', 'restrita'].includes(id)
const active = (id: string): boolean => id !== 'agente-arquivado'

const world = (actor: Person, rows: FolderRow[], grants: Record<string, string[]>): World => {
  const folders = rows.map((r) => folderOf(r, [], here, (grants[r.id] ?? []).map((agentId) => ({ agentId, level: 'read' as const })), active))
  return {
    actor,
    folders,
    rows: new Map(rows.map((r) => [r.id, r])),
    people: new Map([
      ['dono', { id: 'dono', role: 'owner' }],
      ['ana', { id: 'ana', role: 'member' }],
      ['restrita', { id: 'restrita', role: 'member' }]
    ]),
    active: new Set(['dono', 'ana', 'restrita']),
    agents: new Set(['agente-financeiro', 'agente-juridico'])
  }
}
const owner: Person = { id: 'dono', name: 'Dono', role: 'owner', about: '' }
const ana: Person = { id: 'ana', name: 'Ana', role: 'member', about: '' }
const restricted: Person = { id: 'restrita', name: 'Restrita', role: 'member', about: '', access: { mode: 'picked', sectors: [], agents: ['agente-financeiro'], channels: [] } }

describe('agents that read a team folder, without a database', () => {
  it('reads the grants as stored, for agents not set aside, and nothing when the folder follows the one above', () => {
    const top = folderOf(row('top', { allAgents: 'read' }), [], here, [{ agentId: 'agente-financeiro', level: 'read' }, { agentId: 'agente-arquivado', level: 'read' }], active)
    expect(top.access).toEqual({ everyone: 'view', allAgents: 'read', people: {}, sectors: {}, agents: { 'agente-financeiro': 'read' } })
    const inherits = folderOf(row('sub', { parentId: 'top', ownAccess: false, everyone: null }), [], here, [{ agentId: 'agente-financeiro', level: 'read' }], active)
    expect(inherits.access).toBeNull()
    // Before 0028 a caller passed no agents: no agent reads, as before.
    expect(folderOf(row('old'), [], here).access).toEqual({ everyone: 'view', people: {}, sectors: {}, agents: {} })
  })

  it('lets the shared rule read the real grants, inherited down until a folder says its own, never to write', () => {
    const w = world(owner, [row('top'), row('sub', { parentId: 'top', ownAccess: false, everyone: null }), row('own', { parentId: 'top', everyone: 'view' })], { top: ['agente-financeiro'] })
    const reads = (agent: string, folder: string, need: 'read' | 'write' = 'read'): boolean => agentMayFor({ id: agent }, [], null, w.folders, folder, need)
    expect(reads('agente-financeiro', 'top')).toBe(true)
    expect(reads('agente-financeiro', 'sub')).toBe(true)
    expect(reads('agente-financeiro', 'own')).toBe(false)
    expect(reads('agente-juridico', 'top')).toBe(false)
    expect(reads('agente-financeiro', 'top', 'write')).toBe(false)
    // Working for a person, the agent reads only what that person sees too.
    expect(agentMayFor({ id: 'agente-financeiro' }, [], ana, w.folders, 'top', 'read')).toBe(true)
    const closed = world(owner, [row('top', { everyone: null })], { top: ['agente-financeiro'] })
    expect(agentMayFor({ id: 'agente-financeiro' }, [], ana, closed.folders, 'top', 'read')).toBe(false)
  })

  it('opens no personal folder to an agent, whatever a grant would say', () => {
    const mine: DocFolder = { ...folderOf(row('mine', { team: false, owner: 'ana', ownAccess: false, everyone: null }), [], here), access: { people: {}, sectors: {}, agents: { 'agente-financeiro': 'read' }, allAgents: 'read' } }
    expect(mine.privateTo).toBe('ana')
    expect(agentMayFor({ id: 'agente-financeiro' }, [], null, [mine], 'mine', 'read')).toBe(false)
  })

  it('shows a person only the agents they see, and keeps the rest in the world', () => {
    const w = world(restricted, [row('top', { allAgents: 'read' })], { top: ['agente-financeiro', 'agente-juridico'] })
    expect(reachesAgent(w, 'agente-financeiro')).toBe(true)
    expect(reachesAgent(w, 'agente-juridico')).toBe(false)
    expect(reachesAgent(w, 'agente-arquivado')).toBe(false)
    expect(shownTo(w, w.folders[0]!).access?.agents).toEqual({ 'agente-financeiro': 'read' })
    expect(shownTo(w, w.folders[0]!).access?.allAgents).toBe('read')
    expect(w.folders[0]!.access?.agents).toEqual({ 'agente-financeiro': 'read', 'agente-juridico': 'read' })
    const all = { ...w, actor: owner }
    expect(shownTo(all, w.folders[0]!).access?.agents).toEqual({ 'agente-financeiro': 'read', 'agente-juridico': 'read' })
  })

  it('widens the audience when an agent reads, and keeps the digest of a folder no agent reads', () => {
    const none = audienceOf(world(owner, [row('top')], {}))('top')
    const one = audienceOf(world(owner, [row('top')], { top: ['agente-financeiro'] }))('top')
    const every = audienceOf(world(owner, [row('top', { allAgents: 'read' })], {}))('top')
    expect(new Set([none, one, every]).size).toBe(3)
    expect(audienceOf(world(owner, [row('top')], { top: ['agente-arquivado'] }))('top')).toBe(none)
  })
})
