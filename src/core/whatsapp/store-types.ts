// Data shared with the legacy store without loading SQLite.
import type { WhatsAppKind, WhatsAppMessage, WhatsAppSettings } from '../../shared/whatsapp'

// What is kept of a cloud number apart from its keys (those are sealed in the app's secrets, see index.ts).
export interface CloudRow {
  phoneId: string
  wabaId: string
  verifiedName?: string
  // The last time Meta was told where to call. 'elsewhere': told, but Meta delivers to `deliversTo` (a number's own override).
  webhook?: { state: 'ok' | 'manual' | 'elsewhere'; url?: string; deliversTo?: string; error?: string }
}

export interface NumberRow {
  id: string
  name: string
  description: string
  kind: WhatsAppKind
  cloud?: CloudRow // 'cloud' only
  phone?: string
  settings: WhatsAppSettings
  createdAt: number
}

// What is known about a conversation: a field left out keeps what was there.
export interface ChatPatch {
  id: string
  name?: string
  softName?: string // used only while the conversation has no name (a profile name never replaces a saved contact's)
  phone?: string
  lastAt?: number
  inboundAt?: number
}

// A message as it is kept: what the window shows, plus what is needed to answer it, react to it or read its file.
// `file` is a path inside the media folder (see media.ts), never one the other side chose.
export type StoredMessage = WhatsAppMessage & { first?: boolean; file?: string; mime?: string; size?: number }

// The oldest message seen in a conversation (stored or not): where "earlier messages" is asked backwards from.
export interface ChatAnchor {
  id: string
  fromMe: boolean
  at: number
}

// The id an agent sees and quotes: the last six characters, upper-case.
export const shortId = (id: string): string => id.slice(-6).toUpperCase()

// A reaction that arrived is kept as a line of its own; its id starts with this so it is never mistaken for a message.
export const REACTION_PREFIX = 'rx:'
