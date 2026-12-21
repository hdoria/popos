// QR management on a single installation. The server handles the link and
// supplies its live status separately. No pairing material belongs here.
import { isNull } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { L } from '../../shared/lang'
import type { Params } from '../../shared/rpc'
import {
  ACCESS_MAX, CHAT_ID_MAX, clampSettings, cleanAccess, dayStart, defaultSettings, DESCRIPTION_MAX, NAME_MAX,
  type WhatsAppAccess, type WhatsAppChat, type WhatsAppNumber, type WhatsAppNumberInput, type WhatsAppState
} from '../../shared/whatsapp'
import { adminError, isAdmin } from '../policy-people'
import type { NumberRow } from '../whatsapp/store-types'
import { fold } from '../whatsapp/tools'
import { keep } from '../whatsapp/wire'
import { shareAdministration } from './administration'
import { presentPerson } from './agents'
import { drizzleOn } from './drizzle'
import { Refusal } from './refusal'
import { agents } from './schema'
import { transaction } from './transaction'
import { WhatsAppStore } from './whatsapp-store'

const WHATSAPP_LOCK = 731_804_344
const SLOT = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function field(value: unknown, label: string, max: number, required: boolean): string {
  if (value !== undefined && typeof value !== 'string') throw new Refusal(L('core.whatsapp.index.labelMustBeText', { label }))
  const text = (value ?? '').trim()
  if (required && !text) throw new Refusal(L('core.whatsapp.index.writeLabel', { label: label.toLowerCase() }))
  if (text.length > max) throw new Refusal(L('core.whatsapp.index.labelIsOverMaxCharacters', { label, max }))
  if (text.includes('\0')) throw new Refusal(L('core.postgresTasks.invalid'))
  return text
}

const nameOf = (v: unknown) => field(v, L('core.whatsapp.index.name'), NAME_MAX, true)
const descriptionOf = (v: unknown) => field(v, L('core.whatsapp.index.description'), DESCRIPTION_MAX, false)

// After shareAdministration, before taking a number's row lock. This also
// serializes selection of an unused slot, which has no row to lock yet.
async function lockedStore(c: PoolClient): Promise<WhatsAppStore> {
  await c.query('SELECT pg_advisory_xact_lock($1)', [WHATSAPP_LOCK])
  return new WhatsAppStore(c)
}

async function need(store: WhatsAppStore, id: string, revision?: string): Promise<NumberRow> {
  const row = typeof id === 'string' && SLOT.test(id) && await store.lockNumber(id)
  if (!row) throw new Refusal(L('core.whatsapp.index.thatWhatsappNumberNoLonger'))
  if (revision !== undefined && revision !== await store.revision(id)) throw new Refusal(L('shared.whatsapp.changed'))
  return row
}

async function withPauses(store: WhatsAppStore, n: NumberRow, chats: WhatsAppChat[], now: number): Promise<WhatsAppChat[]> {
  const ms = n.settings.pauseOnHumanMin * 60_000
  if (!ms || !chats.length) return chats
  const last = await store.lastHuman(n.id, now - ms)
  return chats.map(chat => {
    const at = last.get(chat.id)
    return at !== undefined && at + ms > now ? { ...chat, pausedUntil: Math.min(at, now) + ms } : chat
  })
}

async function view(store: WhatsAppStore, n: NumberRow, now = Date.now()): Promise<WhatsAppNumber> {
  const access = await store.access(n.id)
  const ids = [...new Set(access.map(a => a.chat))]
  const chats = ids.length ? await store.chats(n.id, ids) : []
  const since = dayStart(now)
  return {
    id: n.id, revision: await store.revision(n.id), name: n.name, description: n.description, kind: 'qr', createdAt: n.createdAt,
    ...(n.phone ? { phone: n.phone } : {}), status: 'disconnected', settings: n.settings,
    access, chats: await withPauses(store, n, chats, now),
    sentToday: await store.sentToday(n.id, since), newToday: await store.newToday(n.id, since)
  }
}

// A replacement must fail as a whole if a selection went stale. In particular,
// dropping an archived agent from the request could silently revoke other grants.
function selection(access: WhatsAppAccess[], active: Set<string>): WhatsAppAccess[] {
  if (!Array.isArray(access)) throw new Refusal(L('core.whatsapp.index.permissionsToSaveAreMissing'))
  if (access.length > ACCESS_MAX) throw new Refusal(L('core.postgresTasks.tooMany'))
  for (const row of access) {
    if (!row || row.level !== 'read' || typeof row.chat !== 'string' || row.chat.length > CHAT_ID_MAX || row.chat.includes('\0') || !keep(row.chat)) {
      throw new Refusal(L('core.postgresTasks.invalid'))
    }
    if (!active.has(row.agentId)) throw new Refusal(L('core.accessPolicy.thatAgentIsntAvailableTo'))
  }
  return cleanAccess(access, active)
}

// A slot can be linked to a different account next time. Cascade all grants,
// contacts, messages and counters away together, retaining only its setup.
async function clearAccount(store: WhatsAppStore, n: NumberRow): Promise<void> {
  await store.removeNumber(n.id)
  await store.addNumber({ ...n, phone: undefined })
}

export class WhatsAppAdmin {
  constructor(private readonly pool: Pool, private readonly slots: readonly string[], private readonly changed?: () => void) {}

  private async run<T>(actorId: string, mode: 'read' | 'write', fn: (store: WhatsAppStore, c: PoolClient) => Promise<T>): Promise<T> {
    const result = await transaction(this.pool, async c => {
      await shareAdministration(c)
      const person = typeof actorId === 'string' && !actorId.includes('\0') && await presentPerson(c, actorId)
      if (!person || !isAdmin(person)) throw new Refusal(adminError())
      return fn(await lockedStore(c), c)
    })
    if (mode === 'write') this.changed?.()
    return result
  }

  authorize(actorId: string, id: string, revision?: string): Promise<NumberRow> {
    return this.run(actorId, 'read', store => need(store, id, revision))
  }

  async prune(): Promise<void> {
    await transaction(this.pool, async c => {
      await shareAdministration(c)
      const store = await lockedStore(c)
      await store.prune()
    })
  }

  async resume(): Promise<NumberRow[]> {
    return transaction(this.pool, async c => {
      await shareAdministration(c)
      const store = await lockedStore(c)
      await store.prune()
      if (!this.slots.length) return []
      return (await store.numbers()).filter(n => n.phone && this.slots.includes(n.id))
    })
  }

  // A phone is bound once. A different phone must start from an empty account.
  async paired(id: string, phone: string): Promise<void> {
    await transaction(this.pool, async c => {
      await shareAdministration(c)
      const store = await lockedStore(c)
      const n = await need(store, id)
      if (!/^\d{5,20}$/.test(phone) || (n.phone && n.phone !== phone)) throw new Refusal(L('core.postgresTasks.invalid'))
      if (!n.phone) await store.updateNumber(id, { phone })
    })
    this.changed?.()
  }

  historyAnchor(actorId: string, id: string, chat: string, revision?: string) {
    return this.run(actorId, 'read', async store => {
      await need(store, id, revision)
      const anchor = await store.hasReadGrant(id, chat) && await store.anchor(id, chat)
      if (!anchor) throw new Refusal(L('core.whatsapp.qrActions.thatConversationCantBeAsked'))
      return { chat, ...anchor }
    })
  }

  state(actorId: string): Promise<WhatsAppState> {
    return this.run(actorId, 'read', async store => {
      const now = Date.now()
      const numbers: WhatsAppNumber[] = []
      for (const n of await store.numbers()) numbers.push(await view(store, n, now))
      return { numbers }
    })
  }

  add(actorId: string, input: WhatsAppNumberInput): Promise<WhatsAppNumber> {
    return this.run(actorId, 'write', async store => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Refusal(L('core.whatsapp.index.numbersDetailsAreMissing'))
      if (input.kind === 'cloud' || input.cloud !== undefined) throw new Refusal(L('core.whatsapp.index.metasOfficialApiIsntAvailable'))
      if (input.kind !== undefined && input.kind !== 'qr') throw new Refusal(L('core.postgresTasks.invalid'))
      const name = nameOf(input.name)
      const description = descriptionOf(input.description)
      const taken = new Set((await store.numbers()).map(n => n.id))
      const id = this.slots.find(slot => SLOT.test(slot) && !taken.has(slot))
      if (!id) throw new Refusal(L('shared.whatsapp.noQrSlot'))
      const n: NumberRow = { id, name, description, kind: 'qr', settings: defaultSettings(), createdAt: Date.now() }
      await store.addNumber(n)
      return view(store, n)
    })
  }

  update(actorId: string, p: Params<'whatsappUpdate'>): Promise<WhatsAppNumber> {
    return this.run(actorId, 'write', async store => {
      const n = await need(store, p?.id, p?.revision)
      const name = p.name === undefined ? n.name : nameOf(p.name)
      const description = p.description === undefined ? n.description : descriptionOf(p.description)
      const settings = clampSettings({ ...n.settings, ...p.settings })
      await store.updateNumber(n.id, { name, description, settings })
      return view(store, { ...n, name, description, settings })
    })
  }

  chats(actorId: string, p: Params<'whatsappChats'>): Promise<WhatsAppChat[]> {
    return this.run(actorId, 'read', async store => {
      const n = await need(store, p?.id, p?.revision)
      const query = typeof p.q === 'string' ? fold(p.q) : ''
      const digits = query.replace(/\D/g, '')
      const chats = (await store.chats(n.id))
        .filter(chat => !query || fold(chat.name).includes(query) || (digits.length >= 3 && chat.phone?.includes(digits)))
        .slice(0, 300)
      return withPauses(store, n, chats, Date.now())
    })
  }

  setAccess(actorId: string, p: Params<'whatsappSetAccess'>): Promise<WhatsAppNumber> {
    return this.run(actorId, 'write', async (store, c) => {
      const n = await need(store, p?.id, p?.revision)
      // Both base roles allowed here see every active agent.
      const active = await drizzleOn(c).select({ id: agents.id }).from(agents).where(isNull(agents.archivedAt))
      const rows = selection(p.access, new Set(active.map(a => a.id)))
      const ids = [...new Set(rows.map(a => a.chat))]
      if (ids.length && (await store.chats(n.id, ids)).length !== ids.length) throw new Refusal(L('core.postgresTasks.invalid'))
      await store.setAccess(n.id, rows)
      return view(store, n)
    })
  }

  // Called after the link has confirmed logout. Recheck the actor even if
  // authorize succeeded before the server asked the device to log out.
  remove(actorId: string, id: string): Promise<{ warning?: string }> {
    return this.run(actorId, 'write', async store => {
      await need(store, id)
      await store.removeNumber(id)
      return {}
    })
  }

  // Internal only. A phone can revoke its link without a signed-in person.
  async loggedOut(id: string): Promise<void> {
    const cleared = await transaction(this.pool, async c => {
      await shareAdministration(c)
      const store = await lockedStore(c)
      const n = await store.lockNumber(id)
      if (!n) return false
      await clearAccount(store, n)
      return true
    })
    if (cleared) this.changed?.()
  }
}
