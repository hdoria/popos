import type { Pool, PoolClient, QueryConfig } from 'pg'
import type { Conversation, Message, Person } from '../../src/shared/types'

// A statement an opening sent, with its values.
export interface Sent {
  sql: string
  values: unknown[]
}

// A pool whose connections note every statement sent while `log` is set. Statements outside an opening go
// unnoted.
export function countingPool(pool: Pool): { pool: Pool; record: <T>(fn: () => Promise<T>) => Promise<{ out: T; sent: Sent[] }> } {
  let log: Sent[] | undefined
  const note = (args: unknown[]): void => {
    const [first, second] = args as [string | QueryConfig, unknown[] | undefined]
    const sql = typeof first === 'string' ? first : first.text
    log?.push({ sql: sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim(), values: (typeof first === 'string' ? second : first.values) ?? [] })
  }
  const wrapClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === 'query') return (...args: unknown[]) => (note(args), (target.query as (...a: unknown[]) => unknown)(...args))
        const value = Reflect.get(target, prop, receiver) as unknown
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      }
    })
  const counted = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === 'connect') return async () => wrapClient(await target.connect())
      if (prop === 'query') return (...args: unknown[]) => (note(args), (target.query as (...a: unknown[]) => unknown)(...args))
      const value = Reflect.get(target, prop, receiver) as unknown
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    }
  })
  return {
    pool: counted,
    record: async (fn) => {
      const sent: Sent[] = []
      log = sent
      try {
        return { out: await fn(), sent }
      } finally {
        log = undefined
      }
    }
  }
}

// The historical opening contract. Compare only the fields captured in the reference.
export interface Comparable {
  you: string
  people: Pick<Person, 'id' | 'name' | 'role' | 'about' | 'access'>[]
  conversations: Pick<Conversation, 'id' | 'kind' | 'name' | 'label' | 'owner' | 'createdBy' | 'people' | 'pair' | 'createdAt' | 'lastAt' | 'unread'>[]
  messages: Pick<Message, 'id' | 'conversationId' | 'author' | 'text' | 'at' | 'threadId'>[]
  since: Record<string, number>
}

const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

export function comparable(o: { you: string; people: Person[]; conversations: Conversation[]; messages: Message[]; since?: Record<string, number> }): Comparable {
  return {
    you: o.you,
    people: o.people.map((p) => defined({ id: p.id, name: p.name, role: p.role, about: p.about, access: p.access })),
    conversations: o.conversations.map((c) => defined({ id: c.id, kind: c.kind, name: c.name, label: c.label, owner: c.owner, createdBy: c.createdBy, people: c.people, pair: c.pair, createdAt: c.createdAt, lastAt: c.lastAt, unread: c.unread ?? 0 })),
    messages: o.messages.map((m) => defined({ id: m.id, conversationId: m.conversationId, author: m.author, text: m.text, at: m.at, threadId: m.threadId })),
    since: o.since ?? {}
  }
}

export const stats = (ms: number[]): { median: number; p95: number; min: number; max: number } => {
  const s = [...ms].sort((a, b) => a - b)
  const n = s.length
  const round = (x: number): number => +x.toFixed(2)
  return { median: round((s[Math.floor((n - 1) / 2)]! + s[Math.floor(n / 2)]!) / 2), p95: round(s[Math.ceil(n * 0.95) - 1]!), min: round(s[0]!), max: round(s[n - 1]!) }
}
