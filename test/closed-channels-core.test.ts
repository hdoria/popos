// Local contracts that still differ from PostgreSQL (test/postgres-closed-channel.test.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Conversation, Message, Person } from '../src/shared/types'
import { bootCore, type Client, type TestCore } from './helpers/core'

let core: TestCore
let ana: Client // the owner
let bruno: Client // a member
let carla: Client // an admin
const ids = { bruno: '', carla: '' }
const crashes: unknown[] = []
const onCrash = (e: unknown): void => void crashes.push(e)

type Snap = { conversations: Conversation[]; messages: Message[] }
const snap = (c: Client): Promise<Snap> => c.call<Snap>('snapshot')
const conv = async (c: Client, id: string): Promise<Conversation | undefined> => (await snap(c)).conversations.find((x) => x.id === id)
const said = async (c: Client, id: string): Promise<Message[]> => (await snap(c)).messages.filter((m) => m.conversationId === id)

const until = async (ok: () => boolean | Promise<boolean>, ms = 6000): Promise<void> => {
  const end = Date.now() + ms
  while (!(await ok())) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

async function join(role: 'member' | 'admin', name: string): Promise<Person> {
  const { code } = await ana.call<{ code: string }>('createInvite', { role })
  const r = await core.ask<{ data: { person?: Person; error?: string } }>({ type: 'join', code, name }, 'join-result')
  if (!r.data.person) throw new Error(r.data.error)
  return r.data.person
}

beforeAll(async () => {
  process.on('unhandledRejection', onCrash)
  process.on('uncaughtException', onCrash)
  core = await bootCore({ server: true })
  ana = core.connect()
  await ana.call('setMyName', { name: 'Ana' })
  ids.bruno = (await join('member', 'Bruno')).id
  ids.carla = (await join('admin', 'Carla')).id
  bruno = core.connect(ids.bruno)
  carla = core.connect(ids.carla)
}, 30_000)
afterAll(() => {
  process.off('unhandledRejection', onCrash)
  process.off('uncaughtException', onCrash)
  expect(crashes).toEqual([])
})

describe('a conversation between two people', () => {
  let pair = ''

  beforeAll(async () => {
    pair = await bruno.call<string>('openPair', { personId: ids.carla })
  })

  it('has no agent answering on its own, and counts as unread for the other person', async () => {
    await bruno.call('sendMessage', { conversationId: pair, text: 'Você viu o orçamento da feira?' })
    await until(async () => ((await conv(carla, pair))?.unread ?? 0) === 1)
    await new Promise((r) => setTimeout(r, 300))
    const all = await said(carla, pair)
    expect(all.filter((m) => m.author.kind === 'agent')).toHaveLength(0)
    expect(all.filter((m) => m.author.kind === 'system')).toHaveLength(0)
    expect(core.toMain.some((m) => m['type'] === 'notify' && m['conversationId'] === pair && JSON.stringify(m['to']) === JSON.stringify([ids.carla]))).toBe(true)
  })

  it('answers when one of them calls an agent in with @', async () => {
    await carla.call('sendMessage', { conversationId: pair, text: '@lia quanto já gastamos?' })
    await until(async () => (await said(bruno, pair)).some((m) => m.author.kind === 'agent'))
    expect(ana.events.some((e) => e.type === 'message' && e.message.conversationId === pair)).toBe(false)
  })
})
