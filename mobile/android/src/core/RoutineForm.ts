import { type JSON, type Routine, arr, at, encodeJSON, num, obj, parseJSON, plain } from './Models'
import { RoutineClock } from './RoutineClock'

/** What the form of a routine holds, with the days and the time on the phone's clock. */
export interface RoutineFields {
  name: string
  agentId: string
  /** A channel's id, or "dm". */
  place: string
  prompt: string
  whenKind: 'time' | 'poll'
  connectorId: string
  tool: string
  /** The filter of what is looked at, as it is typed. */
  args: string
  enabled: boolean
  once: boolean
  /** Minutes since midnight. */
  time: number
  days: Set<number>
  every: number
}

export const newRoutine: Readonly<RoutineFields> = {
  name: '', agentId: '', place: 'dm', prompt: '', whenKind: 'time', connectorId: '', tool: '', args: '{}',
  enabled: true, once: false, time: 9 * 60, days: new Set([1, 2, 3, 4, 5]), every: 5,
}

type IsChannel = (conversationId: string) => boolean

/** Kotlin's String.toIntOrNull. */
function toIntOrNull(s: string): number | null {
  if (!/^[+-]?\d+$/.test(s)) return null
  const n = parseInt(s, 10)
  return n >= -2147483648 && n <= 2147483647 ? n : null
}

/**
 * The form of a routine, new or `existing`, and all it sends up. The server keeps the days and the time on its own
 * clock and never says which: `phoneOffset` is this phone's, in minutes from UTC. (RoutineForm.swift)
 */
export class RoutineForm {
  constructor(
    readonly existing: Routine | null,
    private readonly phoneOffset: number,
  ) {}

  /** As it opens. `routines`: any of them may tell the server's clock. */
  opened(firstAgent: string | undefined, isChannel: IsChannel, routines: readonly Routine[]): RoutineFields {
    const r = this.existing
    const f: RoutineFields = { ...newRoutine, agentId: firstAgent ?? '' }
    if (r === null) return f
    f.name = r.name
    f.agentId = r.agentId
    f.prompt = r.prompt
    f.enabled = r.enabled
    f.place = isChannel(r.conversationId) ? r.conversationId : 'dm'
    const s = obj(r.schedule)
    if (s !== undefined) {
      const days = arr(at(s, 'days'))
      if (days !== undefined) f.days = new Set(days.map(num).filter((d) => d !== undefined).map(Math.trunc))
      const time = plain(at(s, 'time'))
      const minutes = time !== undefined ? RoutineClock.minutes(time) : null
      if (minutes !== null) {
        const here = RoutineClock.shift(f.days, minutes, this.phoneOffset - (this.knownOffset(routines) ?? this.phoneOffset))
        f.days = here.days
        f.time = here.minutes
      }
      f.once = at(s, 'once') === true
    }
    const t = this.oldPoll
    if (t !== undefined) {
      f.whenKind = 'poll'
      f.connectorId = plain(at(t, 'connectorId')) ?? ''
      f.tool = plain(at(t, 'tool')) ?? ''
      f.every = toIntOrNull(plain(at(t, 'everyMinutes')) ?? '') ?? f.every
      const args = at(t, 'args')
      if (args !== undefined) f.args = encodeJSON(args)
    }
    return f
  }

  private get oldPoll(): Record<string, JSON> | undefined {
    const t = obj(this.existing?.trigger)
    return plain(at(t, 'kind')) === 'poll' ? t : undefined
  }

  /** A single weekly time can't stand for a calendar date, a monthly run or several times a day, nor a webhook have one: those stay as they are. */
  get keepsSchedule(): boolean {
    const s = obj(this.existing?.schedule)
    return plain(at(obj(this.existing?.trigger), 'kind')) === 'webhook' || ['date', 'monthDay', 'times'].some((key) => at(s, key) != null)
  }

  /** The filter, or null when it isn't an object. */
  static args(typed: string): JSON | null {
    let read: JSON | null = null
    try { read = parseJSON(typed) } catch { /* Still being typed. */ }
    return obj(read) !== undefined ? read : typed.trim().length === 0 ? {} : null
  }

  /** What starts it when something new shows up, or null while something is missing. */
  trigger(f: RoutineFields): Record<string, JSON> | null {
    const args = RoutineForm.args(f.args)
    if (f.whenKind !== 'poll' || f.connectorId.length === 0 || f.tool.length === 0 || args === null) return null
    const old = this.oldPoll
    // Of the same thing, it keeps what it already saw.
    const seen = plain(at(old, 'connectorId')) === f.connectorId && plain(at(old, 'tool')) === f.tool ? old : undefined
    return { ...seen, kind: 'poll', connectorId: f.connectorId, tool: f.tool, args, everyMinutes: f.every }
  }

  canSave(f: RoutineFields): boolean {
    return f.name.trim().length > 0 && f.agentId.length > 0 && f.prompt.trim().length > 0 &&
      (this.keepsSchedule || (f.whenKind === 'time' ? f.days.size > 0 : this.trigger(f) !== null))
  }

  /**
   * Where it posts, or null for this person's direct conversation with its agent. Its own direct conversation stays:
   * an admin who changes someone else's routine doesn't move it to theirs.
   */
  conversation(f: RoutineFields, isChannel: IsChannel): string | null {
    if (f.place !== 'dm') return f.place
    const r = this.existing
    return r !== null && r.agentId === f.agentId && !isChannel(r.conversationId) ? r.conversationId : null
  }

  /**
   * The server's clock, for a save to go by, taken before it goes. With no routine to say it, it is taken for the
   * phone's, and `moved` tells from the answer when it isn't.
   */
  clock(routines: readonly Routine[]): ServerClock {
    return { offset: this.knownOffset(routines) ?? this.phoneOffset }
  }

  /** Read from a routine's next run: this one's, else any other's. Null when none says. */
  private knownOffset(routines: readonly Routine[]): number | null {
    for (const r of [...(this.existing !== null ? [this.existing] : []), ...routines]) {
      if (!r.enabled || r.trigger != null || arr(at(obj(r.schedule), 'times'))) continue
      const time = plain(at(obj(r.schedule), 'time'))
      if (time === undefined || r.nextAt == null) continue
      const offset = RoutineClock.serverOffset(time, r.nextAt)
      if (offset !== null) return offset
    }
    return null
  }

  /** What saveRoutine takes. */
  params(f: RoutineFields, conversationId: string, clock: ServerClock): { routine: Record<string, JSON> } {
    const r: Record<string, JSON> = {
      name: f.name.trim(), agentId: f.agentId, conversationId, prompt: f.prompt, enabled: f.enabled,
      schedule: this.schedule(f, clock.offset),
    }
    const id = clock.savedId ?? this.existing?.id
    if (id !== undefined) r.id = id
    if (this.keepsSchedule) {
      if (this.existing?.schedule) r.schedule = this.existing.schedule
      else delete r.schedule
      if (this.existing?.trigger) r.trigger = this.existing.trigger
    } else {
      const trigger = this.trigger(f)
      if (trigger !== null) r.trigger = trigger
    }
    return { routine: r }
  }

  /** The answer of a save tells another clock than the one it went by: it goes once more by this one, for it to run when it was picked here. */
  moved(answer: JSON | null, f: RoutineFields, clock: ServerClock): ServerClock | null {
    if (this.keepsSchedule || f.whenKind === 'poll') return null
    const back = obj(answer)
    const [id, time, nextAt] = [plain(at(back, 'id')), plain(at(obj(at(back, 'schedule')), 'time')), num(at(back, 'nextAt'))]
    if (id === undefined || time === undefined || nextAt === undefined) return null
    const offset = RoutineClock.serverOffset(time, nextAt)
    return offset === null || offset === clock.offset ? null : { offset, savedId: id }
  }

  /** The days and the time as they were picked, on a clock `offset` minutes from UTC. */
  private schedule(f: RoutineFields, offset: number): JSON {
    const there = RoutineClock.shift(f.days, f.time, offset - this.phoneOffset)
    return { days: [...there.days].sort((a, b) => a - b), time: RoutineClock.time(there.minutes), ...(f.once && { once: true }) }
  }
}

/** In minutes from UTC. `savedId`: of the routine whose save told it, which the server has already. */
export interface ServerClock {
  readonly offset: number
  readonly savedId?: string
}

/** A routine turned on or off: saveRoutine takes it whole. */
export function turned(r: Routine, on: boolean): { routine: Record<string, JSON> } {
  return {
    routine: {
      id: r.id, name: r.name, agentId: r.agentId, conversationId: r.conversationId, prompt: r.prompt, enabled: on,
      ...(r.schedule != null && { schedule: r.schedule }), ...(r.trigger != null && { trigger: r.trigger }),
    },
  }
}
