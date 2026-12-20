// Where the Quadro is in the sidebar (components/sidebar-top.ts useAvailable): on PostgreSQL whenever the server keeps
// the person's to-dos (tasks, saveTask, removeTask), with no agent and no mission done; not where one of them is
// missing. On the SQLite core it stays as it was: only with agents, once the missions brought it.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Method } from '../src/shared/rpc'
import type { Agent } from '../src/shared/types'
import type { State } from '../src/renderer/src/store'

const h = vi.hoisted(() => ({ agents: [] as unknown[], board: false }))
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return { ...real, useStore: <T,>(select: (s: State) => T): T => select({ ...real.getState(), agents: h.agents } as State) }
})
vi.mock('../src/renderer/src/components/Hubs', () => ({ useHubTabs: () => [] }))
vi.mock('../src/renderer/src/components/Missions', () => ({ useSidebarParts: () => ({ shows: (p: string) => p === 'board' && h.board, fresh: () => false, seen: () => undefined }) }))
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { setServed } = await import('../src/renderer/src/served')
const { useAvailable } = await import('../src/renderer/src/components/sidebar-top')

const desk = { id: 'a1', name: 'Desk', handle: 'desk', role: '', color: 'sky', archived: false } as Agent
let seen: string[] = []
function Items(): null {
  seen = useAvailable()
  return null
}

describe('the Quadro in the sidebar', () => {
  let root: ReturnType<typeof createRoot>
  const items = async (methods: Method[] | undefined, agents: Agent[], board: boolean): Promise<string[]> => {
    setServed(methods ? { postgres: { methods } } : {})
    h.agents = agents
    h.board = board
    await act(async () => root.render(<Items key={Math.random()} />))
    return seen
  }
  beforeEach(() => {
    root = createRoot(document.getElementById('root')!)
  })
  afterEach(() => {
    act(() => root.unmount())
    setServed({})
  })

  it('is there on PostgreSQL with the to-dos served, with no agent and no mission', async () => {
    expect(await items(['snapshot', 'tasks', 'saveTask', 'removeTask'], [], false)).toContain('board')
    expect(await items(['snapshot', 'tasks', 'saveTask', 'removeTask', 'startTask'], [desk], true)).toContain('board')
  })

  it('is not there on PostgreSQL when a to-do method is missing', async () => {
    expect(await items(['snapshot', 'tasks', 'saveTask'], [desk], true)).not.toContain('board')
    expect(await items(['snapshot', 'saveTask', 'removeTask'], [desk], true)).not.toContain('board')
  })

  it('stays as it was on the SQLite core: with agents, once the missions brought it', async () => {
    expect(await items(undefined, [], true)).not.toContain('board')
    expect(await items(undefined, [desk], false)).not.toContain('board')
    expect(await items(undefined, [desk], true)).toContain('board')
  })
})
