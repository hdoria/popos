import { type JSON, arr, at, obj, str } from './Models'
import { isDate, type RoutineTimes, timesOf } from './ProposalTimes'

/**
 * What an agent proposes, for whoever asked to decide (src/shared/tool-approvals.ts ToolProposalView): exactly what
 * would be made, saved or sent. Approving runs it, so the card has to show all of it. One with anything this phone
 * doesn't know is not read at all: it waits, and is decided on the computer.
 */
export type Proposed =
  | { readonly tool: 'create_channel'; readonly name: string; readonly topic?: string }
  | { readonly tool: 'create_task'; readonly title: string; readonly notes?: string; readonly due?: string; readonly byAgent: boolean }
  | { readonly tool: 'create_routine'; readonly name: string; readonly prompt: string; readonly times: RoutineTimes }
  | { readonly tool: 'create_wiki_page'; readonly title: string; readonly body: string }
  | { readonly tool: 'edit_wiki_page'; readonly title: string; readonly before: string; readonly after: string }
  | { readonly tool: 'create_document'; readonly name: string; readonly content: string; readonly folder?: string; readonly waits: boolean }
  | { readonly tool: 'remember'; readonly text: string }
  | { readonly tool: 'service_propose'; readonly service: string; readonly call: string; readonly sent: string; readonly ranCode: boolean; readonly readOutside: boolean }

/** A field of the card: `kind` is what this app calls it, and the rest is the agent's. */
export type CardField =
  | { readonly kind: 'due'; readonly day: string }
  | { readonly kind: 'when'; readonly times: RoutineTimes }
  | { readonly kind: TextKind; readonly text: string }
export type TextKind =
  | 'channel' | 'topic' | 'task' | 'details' | 'routine' | 'request' | 'page' | 'pageText' | 'before' | 'after'
  | 'document' | 'folder' | 'documentText' | 'memory' | 'service' | 'action' | 'sent'

/** What this app says of it before it is decided. */
export type CardNote =
  | 'channelOnlyYou' | 'taskByAgent' | 'taskUnassigned' | 'taskOnlyYou' | 'routineHere' | 'routineOnlyYou' | 'pageRest' | 'pageEveryone'
  | 'documentNoFolder' | 'documentWaits' | 'documentReaders' | 'memoryHere' | 'serviceAccount' | 'serviceExactly' | 'serviceAfterCode' | 'serviceAfterReading' | 'serviceAfterBoth'

export interface ProposalCard {
  readonly tool: Proposed['tool']
  readonly fields: readonly CardField[]
  readonly notes: readonly CardNote[]
  /** Too long to read at a glance: it is opened whole before it can be approved. */
  readonly long: boolean
  /** All its fields as one text: another one means that what was read is no longer what it would do. */
  readonly words: string
  /** Its first field on one line, to tell it from another by ear. */
  readonly brief: string
}

/** How much of a proposal is on screen: the lines each text is cut to, if any. A cut one is never approved. */
export interface ProposalSight {
  readonly lines: number | undefined
  readonly approve: boolean
}

/** How it ended, in the words of what it would do. */
export type Ending =
  | 'channelDone' | 'taskDone' | 'routineDone' | 'pageDone' | 'documentDone' | 'documentDoneWaits' | 'memoryDone' | 'serviceDone'
  | 'channelFailed' | 'taskFailed' | 'routineFailed' | 'pageFailed' | 'pageEditFailed' | 'documentFailed' | 'memoryFailed' | 'serviceFailed'
  | 'refusedCreated' | 'refusedSaved' | 'refusedKept' | 'refusedSent'
  | 'expiredCreated' | 'expiredSaved' | 'expiredKept' | 'expiredSent'
  | 'revokedCreated' | 'revokedSaved' | 'revokedKept' | 'revokedSent'
  | 'pageChanged' | 'documentChanged' | 'serviceChanged' | 'serviceRunning' | 'serviceUnknown' | 'serviceReconnected' | 'serviceBlocked'
  /** This phone can't say how. */
  | 'unseen'

const created = { refused: 'refusedCreated', expired: 'expiredCreated', revoked: 'revokedCreated' } as const
const saved = { refused: 'refusedSaved', expired: 'expiredSaved', revoked: 'revokedSaved' } as const
const ENDINGS: Record<Proposed['tool'], Readonly<Record<string, Ending>>> = {
  create_channel: { ...created, done: 'channelDone', failed: 'channelFailed' },
  create_task: { ...created, done: 'taskDone', failed: 'taskFailed' },
  create_routine: { ...created, done: 'routineDone', failed: 'routineFailed' },
  create_wiki_page: { ...saved, done: 'pageDone', failed: 'pageFailed' },
  edit_wiki_page: { ...saved, done: 'pageDone', failed: 'pageEditFailed', changed: 'pageChanged' },
  create_document: { ...saved, done: 'documentDone', failed: 'documentFailed', changed: 'documentChanged' },
  remember: { done: 'memoryDone', failed: 'memoryFailed', refused: 'refusedKept', expired: 'expiredKept', revoked: 'revokedKept' },
  service_propose: {
    done: 'serviceDone', failed: 'serviceFailed', refused: 'refusedSent', expired: 'expiredSent', revoked: 'revokedSent', changed: 'serviceChanged',
    running: 'serviceRunning', unknown: 'serviceUnknown', reconnected: 'serviceReconnected', blocked: 'serviceBlocked',
  },
}

/** The fields of a proposal, one by one. Whole only when each was there, of its kind, and none was left unread. */
class Fields {
  private readonly left: Set<string>
  private good = true
  constructor(private readonly o: Readonly<Record<string, JSON>>) {
    this.left = new Set(Object.keys(o))
  }

  /** What says how the proposal is, not what it would do. */
  skip(...keys: string[]): void {
    for (const key of keys) this.left.delete(key)
  }

  json(key: string): JSON | undefined {
    this.left.delete(key)
    return at(this.o, key) ?? undefined
  }

  text(key: string): string {
    const v = str(this.json(key))
    if (v === undefined) this.good = false
    return v ?? ''
  }

  /** One with nothing to read in it says as little as none. */
  words(key: string): string {
    const v = this.text(key)
    if (v.trim() === '') this.good = false
    return v
  }

  maybe(key: string): string | undefined {
    return this.json(key) === undefined ? undefined : this.text(key)
  }

  flag(key: string): boolean {
    const v = this.json(key)
    if (v !== undefined && typeof v !== 'boolean') this.good = false
    return v === true
  }

  need<T>(v: T | null, otherwise: T): T {
    if (v === null) this.good = false
    return v ?? otherwise
  }

  get whole(): boolean {
    return this.good && this.left.size === 0
  }
}

const NEVER: RoutineTimes = { on: { kind: 'everyDay' }, at: [] }

function proposedIn(tool: string, f: Fields): Proposed | null {
  switch (tool) {
    case 'create_channel':
      f.skip('channelId')
      return { tool, name: f.words('channelName'), topic: f.maybe('channelTopic') }
    case 'create_task': {
      const due = f.maybe('due')
      return { tool, title: f.words('title'), notes: f.maybe('notes'), due: due === undefined ? due : f.need(isDate(due) ? due : null, ''), byAgent: f.flag('byAgent') }
    }
    case 'create_routine':
      return { tool, name: f.words('name'), prompt: f.words('prompt'), times: f.need(timesOf(f.json('schedule')), NEVER) }
    case 'create_wiki_page':
      return { tool, title: f.words('title'), body: f.words('body') }
    case 'edit_wiki_page':
      return { tool, title: f.words('title'), before: f.words('before'), after: f.text('after') }
    case 'create_document':
      f.skip('folderId')
      return { tool, name: f.words('name'), content: f.words('content'), folder: f.maybe('folder'), waits: f.flag('waits') }
    case 'remember':
      return { tool, text: f.words('text') }
    case 'service_propose':
      return { tool, service: f.words('service'), call: f.words('call'), sent: f.words('arguments'), ranCode: f.flag('ranCode'), readOutside: f.flag('readOutside') }
    default:
      return null
  }
}

export class ToolProposal {
  private constructor(
    readonly id: string,
    readonly tool: string,
    /** pending | done | refused | expired | revoked | failed | running | changed | unknown | reconnected | blocked */
    readonly status: string,
    readonly createdAt: number,
    /** Whoever asked changed its words before approving. */
    readonly edited: boolean,
    /** Null when this phone can't show all of it. */
    readonly what: Proposed | null,
    /** What the server takes other words for, as it sent it. */
    readonly editable: JSON | undefined,
  ) {}

  /** It waits for this person, whether or not this phone can show it. */
  get waits(): boolean {
    return this.status === 'pending'
  }

  /** It can be approved or refused here: all it would do is on the card. */
  get decidable(): boolean {
    return this.waits && this.what !== null && this.id !== ''
  }

  get ending(): Ending | null {
    if (this.waits) return null
    if (this.what === null) return 'unseen'
    if (this.what.tool === 'create_document' && this.what.waits && this.status === 'done') return 'documentDoneWaits'
    return ENDINGS[this.what.tool][this.status] ?? 'unseen'
  }

  /** The same, with these words in place of the agent's. */
  as(what: Proposed): ToolProposal {
    return new ToolProposal(this.id, this.tool, this.status, this.createdAt, this.edited, what, this.editable)
  }

  static decode(json: JSON): ToolProposal {
    const o = obj(json) ?? {}
    const f = new Fields(o)
    f.skip('id', 'tool', 'status', 'state', 'result', 'createdAt', 'expiresAt', 'decidedAt', 'edited', 'editable')
    const tool = str(at(o, 'tool')) ?? ''
    const what = proposedIn(tool, f)
    const createdAt = at(o, 'createdAt')
    return new ToolProposal(
      str(at(o, 'id')) ?? '',
      tool,
      str(at(o, 'status')) ?? '',
      typeof createdAt === 'number' ? createdAt : 0,
      at(o, 'edited') === true,
      f.whole ? what : null,
      at(o, 'editable'),
    )
  }
}

const texts = (...fields: readonly [TextKind, string | undefined][]): CardField[] =>
  fields.flatMap(([kind, text]) => (text === undefined ? [] : [{ kind, text }]))

/** What was read before a service's call that may have shaped it, in one sentence, whatever it was. */
function cameBefore(p: { readonly ranCode: boolean; readonly readOutside: boolean }): CardNote[] {
  if (p.ranCode) return [p.readOutside ? 'serviceAfterBoth' : 'serviceAfterCode']
  return p.readOutside ? ['serviceAfterReading'] : []
}

function shown(p: Proposed): { fields: CardField[]; notes: CardNote[] } {
  switch (p.tool) {
    case 'create_channel':
      return { fields: texts(['channel', p.name], ['topic', p.topic]), notes: ['channelOnlyYou'] }
    case 'create_task':
      return {
        fields: [...texts(['task', p.title], ['details', p.notes]), ...(p.due === undefined ? [] : [{ kind: 'due', day: p.due } as const])],
        notes: [p.byAgent ? 'taskByAgent' : 'taskUnassigned', 'taskOnlyYou'],
      }
    case 'create_routine':
      return {
        fields: [...texts(['routine', p.name]), { kind: 'when', times: p.times }, ...texts(['request', p.prompt])],
        notes: ['routineHere', 'routineOnlyYou'],
      }
    case 'create_wiki_page':
      return { fields: texts(['page', p.title], ['pageText', p.body]), notes: ['pageEveryone'] }
    case 'edit_wiki_page':
      return { fields: texts(['page', p.title], ['before', p.before], ['after', p.after]), notes: ['pageRest', 'pageEveryone'] }
    case 'create_document':
      return {
        fields: texts(['document', p.name], ['folder', p.folder], ['documentText', p.content]),
        notes: [...(p.folder === undefined ? ['documentNoFolder' as const] : []), ...(p.waits ? ['documentWaits' as const] : []), 'documentReaders'],
      }
    case 'remember':
      return { fields: texts(['memory', p.text]), notes: ['memoryHere'] }
    case 'service_propose':
      return {
        fields: texts(['service', p.service], ['action', p.call], ['sent', p.sent]),
        notes: ['serviceAccount', 'serviceExactly', ...cameBefore(p)],
      }
  }
}

/** The beginning of a text on one line, to tell what has it from another by ear. */
export function briefOf(text: string): string {
  const signs = [...text.replace(/\s+/g, ' ').trim()]
  return signs.length > 80 ? signs.slice(0, 80).join('') + '…' : signs.join('')
}

/** All a card shows of what it would do. Null when this phone can't show all of it. */
export function cardOf(p: ToolProposal): ProposalCard | null {
  if (p.what === null) return null
  const { fields, notes } = shown(p.what)
  const said = fields.map((f) => ('text' in f ? f.text : '')).join('\n')
  const first = fields[0]
  return { tool: p.what.tool, fields, notes: p.waits ? notes : [], long: said.length > 280 || said.split('\n').length > 7, words: JSON.stringify(fields), brief: first !== undefined && 'text' in first ? briefOf(first.text) : '' }
}

/** What a card may show and offer. `opened`: the words of the one this person opened whole, if any (ProposalCard.words). */
export function sightOf(p: ToolProposal, opened: string | null): ProposalSight {
  const card = cardOf(p)
  const cut = card !== null && card.long && card.words !== opened
  return { lines: cut ? 3 : undefined, approve: p.decidable && !cut }
}

/** The conversations where a proposal waits for this person when the line opens (src/shared/rpc.ts Snapshot.postgres). */
export function proposedAtOpening(postgres: JSON | undefined): string[] {
  const ids = (arr(at(obj(postgres), 'boardReplies')) ?? []).flatMap((json) => {
    const r = obj(json)
    const id = str(at(r, 'conversationId'))
    return id === undefined || typeof at(r, 'approvalUntil') !== 'number' ? [] : [id]
  })
  return [...new Set(ids)]
}

export { editableTexts, reworded, wrongText, type EditableText, type OwnTexts } from './ProposalEdits'
