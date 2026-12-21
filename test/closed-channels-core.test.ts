// Local contracts that still differ from PostgreSQL (test/postgres-closed-channel.test.ts).
// The group tests share one core and run in order.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Agent, Conversation, Message, Person } from '../src/shared/types'
import { bootCore, type Client, type TestCore } from './helpers/core'

let core: TestCore
let ana: Client // the owner
let bruno: Client // a member
let carla: Client // an admin
let dani: Client // a member
const ids = { ana: '', bruno: '', carla: '', dani: '' }
const crashes: unknown[] = []
const onCrash = (e: unknown): void => void crashes.push(e)

type Snap = { you: string; conversations: Conversation[]; messages: Message[]; agents: Agent[] }
const snap = (c: Client): Promise<Snap> => c.call<Snap>('snapshot')
const conv = async (c: Client, id: string): Promise<Conversation | undefined> => (await snap(c)).conversations.find((x) => x.id === id)
const said = async (c: Client, id: string): Promise<Message[]> => (await snap(c)).messages.filter((m) => m.conversationId === id)
const fails = async (p: Promise<unknown>): Promise<string> => p.then(() => '', (e: Error) => e.message || 'failed')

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
  ids.ana = (await snap(ana)).you
  ids.bruno = (await join('member', 'Bruno')).id
  ids.carla = (await join('admin', 'Carla')).id
  ids.dani = (await join('member', 'Dani')).id
  bruno = core.connect(ids.bruno)
  carla = core.connect(ids.carla)
  dani = core.connect(ids.dani)
}, 30_000)
afterAll(() => {
  process.off('unhandledRejection', onCrash)
  process.off('uncaughtException', onCrash)
  expect(crashes).toEqual([])
})

describe('a closed channel', () => {
  let group = ''

  it('is read by its people alone: not by the owner, not by an admin', async () => {
    const lia = (await snap(ana)).agents.find((a) => a.handle === 'lia')!.id
    group = await bruno.call<string>('createChannel', { name: '', label: 'Feira de dezembro', topic: 'O estande e os gastos', people: [ids.dani], agentIds: [lia] })
    const mine = (await conv(bruno, group))!
    expect(mine).toMatchObject({ kind: 'channel', name: 'feira-de-dezembro', label: 'Feira de dezembro', topic: 'O estande e os gastos', createdBy: ids.bruno, members: [lia] })
    expect(mine.people!.map((p) => p.id).sort()).toEqual([ids.bruno, ids.dani].sort())
    expect(await conv(dani, group)).toBeTruthy()
    expect(await conv(ana, group)).toBeUndefined()
    expect(await conv(carla, group)).toBeUndefined()
    expect(await fails(ana.call('sendMessage', { conversationId: group, text: 'oi' }))).not.toBe('')
    expect(await fails(carla.call('setChannelPeople', { id: group, people: [ids.carla] }))).not.toBe('')
    expect(await fails(carla.call('deleteConversation', { id: group }))).not.toBe('')
  })

  it('lets someone leave, and whoever looks after it only after naming who does next', async () => {
    await dani.call('leaveChannel', { id: group })
    expect(await conv(dani, group)).toBeUndefined()
    expect((await conv(bruno, group))!.people!.map((p) => p.id)).toEqual([ids.bruno])
    await bruno.call('setChannelPeople', { id: group, people: [ids.dani, ids.carla] })
    expect((await conv(carla, group))!.people!.map((p) => p.id)).toEqual([ids.bruno, ids.dani, ids.carla])
    expect(await fails(bruno.call('leaveChannel', { id: group }))).not.toBe('')
    expect(await fails(bruno.call('leaveChannel', { id: group, to: ids.ana }))).not.toBe('')
    await bruno.call('leaveChannel', { id: group, to: ids.dani })
    expect(await conv(bruno, group)).toBeUndefined()
    const now = (await conv(dani, group))!
    expect(now.createdBy).toBe(ids.dani)
    expect(now.people!.map((p) => p.id)).toEqual([ids.dani, ids.carla])
    expect((await said(dani, group)).some((m) => m.author.kind === 'system' && m.text.includes('Dani'))).toBe(true)
    // Only its keeper changes it now.
    expect(await fails(carla.call('setTopic', { id: group, topic: 'outro' }))).not.toBe('')
    await dani.call('setTopic', { id: group, topic: 'A feira' })
    expect((await conv(carla, group))!.topic).toBe('A feira')
  })

  it('passes to whoever has been in it the longest when its keeper is removed', async () => {
    await ana.call('removePerson', { id: ids.dani })
    await until(async () => (await conv(carla, group))?.createdBy === ids.carla)
    const now = (await conv(carla, group))!
    expect(now.people!.map((p) => p.id)).toEqual([ids.carla])
    expect((await said(carla, group)).some((m) => m.author.kind === 'system' && m.text.includes('Carla'))).toBe(true)
    // The owner who removed them still doesn't read it.
    expect(await conv(ana, group)).toBeUndefined()
  })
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
