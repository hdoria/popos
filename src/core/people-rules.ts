// The reference core and PostgreSQL server share these rules about people without a database.
import { createHash, randomBytes } from 'node:crypto'
import { L } from '../shared/lang'
import type { Conversation, Person } from '../shared/types'
import { isAdmin } from './policy-people'

export const INVITE_DAYS = 7
export { JOINED_NOTICE_DAYS } from '../shared/inbox-expiry'

export const MAX_NAME = 60

// A person's key is `p_` and 43 characters; only its hash is kept, and the same for an invite's code.
export const newKey = (): string => `p_${randomBytes(32).toString('base64url')}`
export const newInviteCode = (): string => randomBytes(24).toString('base64url')
export const hashSecret = (secret: string): string => createHash('sha256').update(secret).digest('base64url')

// Only admins and the person see their access and sign-in email details.
export function accessVisibleTo(viewer: Pick<Person, 'id' | 'role'>, who: Pick<Person, 'id'>): boolean {
  return isAdmin(viewer) || viewer.id === who.id
}

export function peopleFor(viewer: Pick<Person, 'id' | 'role'>, people: Person[]): Person[] {
  return people.map((p) => {
    if (accessVisibleTo(viewer, p)) return p
    const { access: _a, sees: _s, email: _email, emailBy: _by, emailAt: _at, ...rest } = p
    return rest
  })
}

// A DM is its person's (one without an owner, from before people, is the Tucano owner's); a channel is everyone's.
export const dmOwner = (c: Pick<Conversation, 'kind' | 'owner'>, ownerId: string): string | undefined => (c.kind === 'dm' ? (c.owner ?? ownerId) : undefined)

// A channel's name, topic, agents and people: whoever looks after it (its maker, or whom it was passed to) and,
// in one open to everyone, the admins; everyone else just talks there. A closed one is its keeper's alone: an
// admin who isn't in it doesn't even see it. A conversation between two people has nothing to change.
export function mayEditChannel(person: Person, c: Pick<Conversation, 'kind' | 'createdBy' | 'people' | 'pair'> | undefined, ownerId: string): boolean {
  if (!c || c.kind !== 'channel' || c.pair) return false
  if ((c.createdBy ?? ownerId) === person.id) return true
  return !c.people && isAdmin(person)
}
export const channelEditError = (): string => L('core.people.onlyWhoeverCreatedTheChannel')

// "@bia", "@biasouza": how a person is called in a message. The first name, when no one else has
// it, or the whole name run together; accents and spaces gone, like a handle.
export const personHandles = (p: Pick<Person, 'name'>): { first: string; full: string } => {
  const plain = p.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const words = plain.split(/\s+/).map((w) => w.replace(/[^a-z0-9_-]/g, '')).filter(Boolean)
  return { first: words[0] ?? '', full: words.join('') }
}

// Names as people read them: case, accents and spacing aside. Two people never share one (the
// agents, @mentions and the log tell people apart by name).
// Two names that read the same are the same: other ways of writing a letter (full width, ligatures),
// characters that show nothing (zero width, soft hyphen, direction marks, variation selectors), accents,
// case, spacing, and lookalikes from other alphabets (a Cyrillic "а" for a Latin "a").
// Spacing aside entirely: "Bia TesteSilva" is "Bia Teste Silva" (both are @biatestesilva).
// Punctuation aside too ("Lia.", "@lia", "Bia-Teste" are Lia, lia and Bia Teste): what tells names
// apart is their letters.
export const nameKey = (n: string): string =>
  [...cleanName(n).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').replace(/rn/g, 'm')].map((c) => LOOKALIKE[c] ?? c).join('')
// A name as it's kept: the same letters written one way, nothing invisible, single spaces. Empty
// when nothing visible is left.
export const cleanName = (n: string): string => stripInvisible(n).replace(/\s+/g, ' ').trim()
// The same letters written one way, less what can't be seen; spacing as typed.
export const stripInvisible = (n: string): string => n.normalize('NFKC').replace(INVISIBLE, '')
// Format characters (zero width, soft hyphen, bidi controls), controls, variation selectors, the
// combining grapheme joiner, and the blank letters some scripts have.
const INVISIBLE = /[\p{Cf}\p{Cc}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0\ufe00-\ufe0f]|\udb40[\udd00-\uddef]/gu
// Small skeleton (after NFKC, which already folds full width, mathematical and circled letters, and
// lowercasing): letters of other alphabets that look like a Latin one, the small capitals and
// phonetic letters that pass for one (U+1D00–1D7F, U+0250–02AF, U+A730–A7FF), and digits that pass for letters.
const LOOKALIKE: Record<string, string> = Object.fromEntries(
  [
    ['аa', 'вb', 'еe', 'ёe', 'һh', 'іi', 'їi', 'јj', 'кk', 'мm', 'нh', 'оo', 'рp', 'сc', 'тt', 'уy', 'үy', 'хx', 'ѕs', 'ԁd', 'ӏl', 'ԛq', 'ԝw', 'ьb'], // Cyrillic
    ['αa', 'βb', 'εe', 'ζz', 'ηh', 'ιi', 'κk', 'μm', 'νn', 'οo', 'ρp', 'τt', 'υy', 'χx', 'ϲc', 'ϳj'], // Greek
    ['ıi', 'ȷj', 'ɡg', '0o', '1l'], // Latin and digits
    ['ᴀa', 'ʙb', 'ᴃb', 'ᴄc', 'ᴅd', 'ᴆd', 'ᴇe', 'ꜰf', 'ɢg', 'ʜh', 'ɪi', 'ᴊj', 'ᴋk', 'ʟl', 'ᴍm', 'ɴn', 'ᴎn', 'ᴏo', 'ᴑo', 'ᴓo', 'ᴘp', 'ꞯq', 'ʀr', 'ʁr', 'ᴙr', 'ᴚr', 'ꜱs', 'ᴛt', 'ᴜu', 'ᴝu', 'ᴞu', 'ᴠv', 'ᴡw', 'ʏy', 'ᴢz', 'ᴣz'], // small capitals and phonetic letters
    ['ꞻa', 'ꞽi', 'ꞵb', 'ꞷo', 'ꭓx', 'ꭖx', 'ꭗx', 'ꭘx', 'ꭙx', 'ꭟe', 'ꬲe', 'ꬳe', 'ꬴe', 'ꬺm', 'ꬻn', 'ꬷl', 'ꬸl', 'ꬹl', 'ꬰa', 'ꬱa', 'ꬽo', 'ꬾo', 'ꬿo', 'ꭀo', 'ꭁo', 'ꭂo', 'ꭃo', 'ꭄo', 'ꭅp', 'ꭆr', 'ꭇr', 'ꭈr', 'ꭉr', 'ꭊr', 'ꭋr', 'ꭌr', 'ꭍs', 'ꭎu', 'ꭏu', 'ꭐu', 'ꭑu', 'ꭒu', 'ꭚy', 'ꭜu', 'ꭝl', 'ꭞu', 'ꭣu', 'ꭤa', 'ꭥo'] // Latin Extended-D/E lookalikes
  ].flat().map((pair) => {
    const [from, ...to] = [...pair] // by code point: a lookalike may be outside the BMP
    return [from!, to.join('')]
  })
)
export const nameLongError = (): string => L('core.people.useANameOfUpToMaxnameCharacters', { maxName: MAX_NAME })
export const nameTakenError = (): string => L('core.people.someoneHereAlreadyHasThat')
