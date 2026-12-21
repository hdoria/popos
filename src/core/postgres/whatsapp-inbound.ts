// The link emits history as ordinary messages with live=false. The final
// history event is just a count. Neither path starts an agent or fetches files.
import type { Pool } from 'pg'
import { CHAT_ID_MAX } from '../../shared/whatsapp'
import type { LinkChange, LinkContent, LinkEvent, LinkMessage } from '../whatsapp/link'
import { REACTION_PREFIX } from '../whatsapp/store-types'
import { contactPatchOf, describe, keep, quotedOf } from '../whatsapp/wire'
import { shareAdministration } from './administration'
import { transaction } from './transaction'
import { WhatsAppStore } from './whatsapp-store'

const STORED_TEXT_MAX = 8_000
const validId = (id: string) => typeof id === 'string' && id.length <= 200 && !!id.trim() && !id.includes('\0') && !id.startsWith(REACTION_PREFIX)

// describe() can use a document's file name as its caption. Keep only the
// words and the placeholder, including in quotes and replacement text.
function words(content?: LinkContent): LinkContent | undefined {
  return content && { type: content.type, text: content.text, poll: content.poll }
}

async function message(store: WhatsAppStore, numberId: string, m: LinkMessage): Promise<boolean> {
  const { id, chat, fromMe } = m
  const at = m.at || Date.now()
  const contact = contactPatchOf({ chat, phone: m.phone, pushName: fromMe ? undefined : m.pushName, lastAt: at })
  if (!contact) return false
  await store.upsertChat(numberId, { ...contact, inboundAt: fromMe ? undefined : at })
  await store.setAnchor(numberId, chat, { id, fromMe, at })
  if (!await store.hasReadGrant(numberId, chat)) return true

  const text = describe(words(m.content))
  if (!text) return false
  const quoted = m.quoted && validId(m.quoted.id) ? quotedOf({ id: m.quoted.id, content: words(m.quoted.content) }) : undefined
  return store.addMessage(numberId, { id, chat, fromMe, at, text: text.slice(0, STORED_TEXT_MAX), quoted })
}

async function change(store: WhatsAppStore, numberId: string, e: LinkChange): Promise<boolean> {
  if (!await store.hasReadGrant(numberId, e.chat)) return false
  // message() also accepts a unique short id. Only the complete wire id
  // and the original author may change a message.
  const target = await store.message(numberId, e.chat, e.target)
  if (!target || target.id !== e.target || target.fromMe !== e.fromMe || target.deleted) return false
  if (e.kind === 'delete') return (await store.setDeleted(numberId, e.chat, e.target)).found
  const text = describe(words(e.content))?.trim()
  return !!text && store.setText(numberId, e.chat, e.target, text.slice(0, STORED_TEXT_MAX), true)
}

export class WhatsAppInbound {
  constructor(private readonly pool: Pool) {}

  // True when the caller can refresh the number, including contact-only arrivals.
  async receive(numberId: string, event: LinkEvent): Promise<boolean> {
    if (event.event !== 'contact' && event.event !== 'message' && event.event !== 'change') return false
    if (typeof event.chat !== 'string' || event.chat.length > CHAT_ID_MAX || event.chat.includes('\0') || !keep(event.chat)) return false
    if (event.event === 'message' && (event.ours || !validId(event.id))) return false
    if (event.event === 'change' && (!validId(event.target) || (event.kind !== 'edit' && event.kind !== 'delete'))) return false

    return transaction(this.pool, async c => {
      await shareAdministration(c)
      const store = new WhatsAppStore(c)
      if (!await store.lockNumber(numberId)) return false
      if (event.event === 'message') return message(store, numberId, event)
      if (event.event === 'change') return change(store, numberId, event)
      const patch = contactPatchOf(event)
      if (!patch) return false
      await store.upsertChat(numberId, patch)
      return true
    }).catch(() => {
      // Driver errors can contain the query parameters, including message text.
      throw new Error('Could not save the WhatsApp event')
    })
  }
}
