// The optional linked-device service belongs to one installation. Only a signed-in
// administrator can ask for a QR code. The event stream carries no phone details.
import type { Pool } from 'pg'
import { Refusal } from '../core/postgres/refusal'
import { WhatsAppAdmin } from '../core/postgres/whatsapp-admin'
import { WhatsAppInbound } from '../core/postgres/whatsapp-inbound'
import { WhatsAppLink } from '../core/whatsapp/link'
import { QrDriver } from '../core/whatsapp/qr'
import { history } from '../core/whatsapp/qr-actions'
import { L } from '../shared/lang'
import type { Params } from '../shared/rpc'
import { limitError, paramsError } from '../shared/rpc-shapes'
import { phoneDigits, type WhatsAppNumber } from '../shared/whatsapp'
import type { PostgresChatPages } from './postgres-chat'
import type { whatsappConfig } from './whatsapp-config'

type Pages = Pick<PostgresChatPages, 'tell' | 'register'>
type Config = NonNullable<ReturnType<typeof whatsappConfig>>
type Method = 'whatsappState' | 'whatsappAdd' | 'whatsappUpdate' | 'whatsappRemove' | 'whatsappConnect' |
  'whatsappDisconnect' | 'whatsappChats' | 'whatsappSetAccess' | 'whatsappHistory'

function checked<M extends Method>(method: M, params: unknown): Params<M> {
  const error = paramsError(method, params) ?? limitError(method, params)
  if (error) throw new Refusal(error)
  if (method !== 'whatsappState' && method !== 'whatsappAdd' && !(params as { revision?: string }).revision) {
    throw new Refusal(L('shared.whatsapp.changed'))
  }
  return params as Params<M>
}

const unavailable = () => new Refusal(L('core.whatsapp.qr.iCouldNotConnectToWhatsapp'))

export class PostgresWhatsApp {
  private readonly admin: WhatsAppAdmin
  private readonly inbound: WhatsAppInbound
  private readonly drivers = new Map<string, QrDriver>()
  private readonly tails = new Map<string, Promise<void>>()
  private stopping = false
  private timer?: NodeJS.Timeout
  private notifying?: Promise<void>
  private notifyAgain = false
  private cleanupTimer?: NodeJS.Timeout
  private cleaning?: Promise<void>

  constructor(private readonly pages: Pages, private readonly pool: Pool, private readonly config?: Config) {
    this.admin = new WhatsAppAdmin(pool, config?.sessions.map(s => s.numberId) ?? [], () => this.changed())
    this.inbound = new WhatsAppInbound(pool)
    // Retention continues even if the operator turns pairing off.
    if (!config) return
    pages.register('whatsappState', async ({ person, params }) => {
      checked('whatsappState', params)
      const state = await this.admin.state(person.id)
      return { numbers: state.numbers.map(n => this.view(n)) }
    })
    pages.register('whatsappAdd', async ({ person, params }) => {
      const n = await this.admin.add(person.id, checked('whatsappAdd', params).number)
      await this.connect(person.id, { id: n.id, revision: n.revision })
      return this.view(n)
    })
    pages.register('whatsappUpdate', ({ person, params }) => {
      const p = checked('whatsappUpdate', params)
      return this.sequence(p.id, async () => this.view(await this.admin.update(person.id, p)))
    })
    pages.register('whatsappChats', ({ person, params }) =>
      this.admin.chats(person.id, checked('whatsappChats', params)))
    pages.register('whatsappSetAccess', async ({ person, params }) => {
      const p = checked('whatsappSetAccess', params)
      return this.sequence(p.id, async () => this.view(await this.admin.setAccess(person.id, p)))
    })
    pages.register('whatsappConnect', ({ person, params }) =>
      this.connect(person.id, checked('whatsappConnect', params)))
    pages.register('whatsappHistory', ({ person, params }) => {
      const { id, chat, revision } = checked('whatsappHistory', params)
      return this.sequence(id, async () => {
        const anchor = await this.admin.historyAnchor(person.id, id, chat, revision)
        const driver = this.drivers.get(id)
        if (!driver) throw unavailable()
        await history(driver, anchor).catch(() => { throw unavailable() })
      })
    })
    pages.register('whatsappDisconnect', ({ person, params }) =>
      this.unlink(person.id, checked('whatsappDisconnect', params), false))
    pages.register('whatsappRemove', ({ person, params }) =>
      this.unlink(person.id, checked('whatsappRemove', params), true))
  }

  private view(n: WhatsAppNumber): WhatsAppNumber {
    const state = this.drivers.get(n.id)?.status
    // Publish a newly linked phone only with the revision committed by paired().
    if (!state || (state.phone && state.phone !== n.phone)) return n
    return { ...n, ...state }
  }

  // One notification per burst of contacts or history. Recheck the full admin list
  // for each burst. Reading the details requires a separate authorized request.
  private changed(): void {
    if (this.stopping || this.timer) return
    if (this.notifying) {
      this.notifyAgain = true
      return
    }
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.notifying = this.pool.query<{ id: string }>("SELECT id FROM people WHERE removed_at IS NULL AND role IN ('owner', 'admin')")
        .then(({ rows }) => {
          if (!this.stopping) for (const row of rows) this.pages.tell({ type: 'whatsapp' }, row.id)
        }).catch(() => { console.error('[server] WhatsApp notification failed') })
        .finally(() => {
          this.notifying = undefined
          if (this.notifyAgain) {
            this.notifyAgain = false
            this.changed()
          }
        })
    }, 500)
    this.timer.unref()
  }

  // Serialize each phone's controls and deliveries. A failed call cannot poison
  // later work. Queue entries from a replaced process must never reach its successor.
  private sequence<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(unavailable())
    const next = (this.tails.get(id) ?? Promise.resolve()).then(fn)
    const tail = next.then(() => {}, () => {})
    this.tails.set(id, tail)
    void tail.then(() => { if (this.tails.get(id) === tail) this.tails.delete(id) })
    return next
  }

  private options(id: string) {
    if (!this.config) throw unavailable()
    const session = this.config.sessions.find(s => s.numberId === id)
    if (!session) throw unavailable()
    return { session, bin: this.config.bin, logLevel: 'none' as const }
  }

  private connect(actor: string, { id, revision, phone }: Params<'whatsappConnect'>): Promise<void> {
    return this.sequence(id, async () => {
      const n = await this.admin.authorize(actor, id, revision)
      const digits = phone === undefined ? undefined : phoneDigits(phone)
      if (phone !== undefined && !digits) throw new Refusal(L('core.whatsapp.index.thatPhoneDoesNotLookValid'))
      if (digits && n.phone && digits !== n.phone) throw unavailable()
      await this.open(id, n.phone, digits)
    })
  }

  private async open(id: string, expectedPhone?: string, phone?: string): Promise<void> {
    const postgres = this.options(id)
    const old = this.drivers.get(id)
    this.drivers.delete(id)
    await old?.stop()
    if (this.stopping) return
    let bound = expectedPhone
    const current = () => !this.stopping && this.drivers.get(id) === driver
    const enqueue = (fn: () => Promise<void>): void => {
      if (!current()) return
      void this.sequence(id, async () => {
        if (current()) await fn()
      }).catch(() => { console.error('[server] WhatsApp event failed') })
    }
    const driver: QrDriver = new QrDriver({
      status: state => {
        if (!current()) return
        if (state.phone && !bound) enqueue(async () => {
          if (bound) return
          await this.admin.paired(id, state.phone!)
          bound = state.phone
        })
        this.changed()
      }
    }, {
      postgres, expectedPhone,
      loggedOut: () => enqueue(async () => {
        this.drivers.delete(id)
        await driver.stop()
        await this.admin.loggedOut(id)
      }),
      receive: event => enqueue(async () => {
        if (bound && await this.inbound.receive(id, event)) this.changed()
      })
    })
    this.drivers.set(id, driver)
    await driver.start(phone, !!expectedPhone)
  }

  private unlink(actor: string, { id, revision }: Params<'whatsappRemove'>, remove: boolean) {
    return this.sequence(id, async () => {
      const n = await this.admin.authorize(actor, id, revision)
      const opts = this.options(id)
      const driver = this.drivers.get(id)
      this.drivers.delete(id)
      try {
        if (driver && driver.status.status !== 'disconnected') {
          await driver.unlink()
        } else {
          // Even an offline number can still have keys. Verify removal before
          // freeing its slot, without asking WhatsApp to start a connection.
          await driver?.stop()
          const link = new WhatsAppLink(opts, { event() {}, log() {} })
          try {
            const ready = await link.start()
            // A crash can leave keys in this slot before paired() records the phone.
            // Only explicit removal may clear those keys. Never connect to them.
            if (ready.linked && n.phone && n.phone !== ready.phone) throw unavailable()
            await this.admin.authorize(actor, id, revision)
            await link.logout()
          } finally {
            await link.stop()
          }
        }
      } catch {
        this.changed()
        throw unavailable()
      }
      // The phone is gone even if the actor lost their role while we waited.
      await this.admin.loggedOut(id)
      if (remove) return this.admin.remove(actor, id)
    })
  }

  async start(): Promise<void> {
    for (const n of await this.admin.resume()) {
      void this.sequence(n.id, () => this.open(n.id, n.phone)).catch(() => {
        console.error('[server] WhatsApp resume failed')
      })
    }
    if (this.stopping) return
    this.cleanupTimer = setInterval(() => {
      if (this.stopping || this.cleaning) return
      this.cleaning = this.admin.prune()
        .catch(() => { console.error('[server] WhatsApp cleanup failed') })
        .finally(() => { this.cleaning = undefined })
    }, 86_400_000)
    this.cleanupTimer.unref()
  }

  async stop(): Promise<void> {
    this.stopping = true
    clearTimeout(this.timer)
    clearInterval(this.cleanupTimer)
    await Promise.all([...this.tails.values(), this.notifying, this.cleaning])
    await Promise.all([...this.drivers.values()].map(d => d.stop()))
    this.drivers.clear()
  }
}
