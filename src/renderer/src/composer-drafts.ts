// The composer's drafts (components/Attachments.tsx, MessageDraft): one per conversation, or per thread, kept while
// the app runs, so leaving a channel doesn't lose the message being typed. Each belongs to the account that typed it
// (the workspace and the person this window is): another account opening the same conversation in this window starts
// with its own, never with what someone else typed or a send of theirs still waiting for its answer.
//
// On a server the page reloads to reconnect (src/server's bridge): the texts are kept in this tab for that moment,
// with the id of a send whose answer never came, and come back once, to the same account only. Images aren't: attach
// them again.
import { TAB_TEXTS } from '../../shared/tab-texts'
import { type KeptDraft, MessageDraft } from './components/Attachments'
import { sessionScope } from './session'
import { getState } from './store'

const RELOAD_KEY = TAB_TEXTS.drafts
type Kept = { account: string; drafts: Record<string, KeptDraft> }

const drafts = new Map<string, MessageDraft>()
const account = (): string => JSON.stringify([sessionScope(), getState().you])
const slot = (key: string): string => `${account()}\u0000${key}`

// What the last reload kept, read once an account is known: dropped unread when it was someone else's.
let stashed = true
function restoreOnce(): void {
  if (!stashed || !getState().you) return
  stashed = false
  try {
    const raw = sessionStorage.getItem(RELOAD_KEY)
    sessionStorage.removeItem(RELOAD_KEY)
    const kept = JSON.parse(raw ?? 'null') as Partial<Kept> | null
    if (!kept || kept.account !== account() || !kept.drafts || typeof kept.drafts !== 'object') return
    for (const [key, d] of Object.entries(kept.drafts)) {
      if (typeof d?.text !== 'string' || (!d.text.trim() && !d.uploadHash)) continue
      draftFor(key).restore({
        text: d.text,
        ...(typeof d.clientId === 'string' ? { clientId: d.clientId } : {}),
        ...(typeof d.uploadHash === 'string' ? { uploadHash: d.uploadHash } : {}),
        ...(d.personalDocs === true ? { personalDocs: true as const } : {}),
        ...(d.searchWeb === true ? { searchWeb: true as const } : {})
      })
    }
  } catch {}
}

export function draftFor(key: string): MessageDraft {
  restoreOnce()
  let draft = drafts.get(slot(key))
  if (!draft) {
    draft = new MessageDraft()
    drafts.set(slot(key), draft)
  }
  return draft
}

// What a conversation's field starts with next time it opens (the introduction leaves the first message there, unsent).
export const setComposerDraft = (key: string, text: string): void => draftFor(key).setText(text)
export const composerDraft = (key: string): string => {
  restoreOnce()
  return drafts.get(slot(key))?.read().text ?? ''
}

// Until this page goes, a moment after it hears that this device was signed out: what is typed meanwhile isn't kept
// either. Signing in again opens another page, which starts without this.
let signedOut = false

// This device was signed out: nothing they wrote stays in it.
export function forgetComposerDrafts(): void {
  signedOut = true
  stashed = false
  drafts.clear()
  try {
    sessionStorage.removeItem(RELOAD_KEY)
  } catch {
    // Storage is off: nothing was kept.
  }
}

// Before the page reloads: this account's texts, and the sends among them still waiting for an answer.
export function keepForReload(): void {
  if (signedOut || !getState().you) return
  restoreOnce()
  const mine = `${account()}\u0000`
  const kept: Kept = { account: account(), drafts: {} }
  for (const [k, d] of drafts) {
    if (!k.startsWith(mine)) continue
    const draft = d.kept()
    if (draft.text.trim() || draft.uploadHash) kept.drafts[k.slice(mine.length)] = draft
  }
  try {
    sessionStorage.setItem(RELOAD_KEY, JSON.stringify(kept))
  } catch {}
}
