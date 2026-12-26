import type { ReactElement, ReactNode } from 'react'

/**
 * A screen without a phone, for the tests: the components run as functions, each piece of React Native is only its
 * name, and what they keep stays between one drawing and the next while they are on screen. Put `hooks` in place of React's.
 */
let kept = new Map<string, unknown[]>()
let own: unknown[] = []
let next = 0
let changed = false
let effects: (() => void)[] = []
/** What each context holds where the drawing is. */
const given = new Map<unknown, unknown>()

const slot = (first: () => unknown): [unknown[], number] => {
  const i = next++
  if (!(i in own)) own[i] = first()
  return [own, i]
}
export const hooks = {
  useState: (first: unknown) => {
    const [mine, i] = slot(() => (typeof first === 'function' ? (first as () => unknown)() : first))
    const set = (v: unknown): void => {
      const now = typeof v === 'function' ? (v as (was: unknown) => unknown)(mine[i]) : v
      changed ||= now !== mine[i]
      mine[i] = now
    }
    return [mine[i], set]
  },
  useRef: (first: unknown) => {
    const [mine, i] = slot(() => ({ current: first }))
    return mine[i]
  },
  useMemo: (make: () => unknown) => {
    const [mine, i] = slot(make)
    return mine[i]
  },
  useCallback: (call: unknown, on: unknown[]) => {
    const [mine, i] = slot(() => ({ call, on }))
    const was = mine[i] as { call: unknown; on: unknown[] }
    if (!on.every((x, n) => Object.is(x, was.on[n]))) mine[i] = { call, on }
    return (mine[i] as { call: unknown }).call
  },
  useContext: (context: { _currentValue: unknown }) => (given.has(context) ? given.get(context) : context._currentValue),
  /** What it follows is read at each drawing. */
  useSyncExternalStore: (_: unknown, now: () => unknown) => now(),
  useReducer: (_: unknown, first: unknown) => [first, (): void => { changed = true }],
  /** Runs after the drawing, when what it depends on changed, and what the last one left is cleaned up first. What leaves the screen isn't. */
  useEffect: (run: () => unknown, on?: unknown[]) => {
    const [mine, i] = slot(() => ({ on: null, clean: null }))
    const last = mine[i] as { on: unknown[] | null; clean: unknown }
    if (last.on !== null && on?.every((x, n) => Object.is(x, last.on?.[n]))) return
    last.on = on ?? []
    effects.push(() => {
      if (typeof last.clean === 'function') last.clean()
      last.clean = run()
    })
  },
}

export interface Props {
  children?: ReactNode
  title?: string
  label?: string
  enabled?: boolean
  numberOfLines?: number
  maxLength?: number
  style?: unknown
  onClick?: () => void
  onPress?: () => void
  disabled?: boolean
  onConfirm?: () => void
  onCancel?: () => void
  back?: () => void
  busy?: boolean
  dismissable?: boolean
  editable?: boolean
  onDismiss?: () => void
  onValueChange?: (text: string) => void
  value?: string
}
/** A piece on screen, in reading order, and all it is inside of. */
export interface Piece {
  readonly type: string
  readonly props: Props
  readonly within: readonly Piece[]
}

function draw(node: ReactNode, path: string, within: readonly Piece[], seen: Set<string>): Piece[] {
  if (Array.isArray(node)) return node.flatMap((n: ReactNode, i) => draw(n, `${path}/${(n as ReactElement | null)?.key ?? i}`, within, seen))
  if (node === null || typeof node !== 'object') return []
  const { type, props, key } = node as ReactElement<Props>
  if (typeof type === 'function') {
    const here = `${path}<${type.name}:${key ?? ''}>`
    seen.add(here)
    own = kept.get(here) ?? []
    kept.set(here, own)
    next = 0
    return draw((type as (p: Props) => ReactNode)(props), here, within, seen)
  }
  // A context: what is inside of it reads what it was given.
  if (typeof type === 'object') {
    const [had, was] = [given.has(type), given.get(type)]
    given.set(type, (props as { value?: unknown }).value)
    const pieces = draw(props.children, `${path}<:${key ?? ''}>`, within, seen)
    if (had) given.set(type, was)
    else given.delete(type)
    return pieces
  }
  const piece: Piece = { type: typeof type === 'string' ? type : '', props, within }
  return [piece, ...draw(props.children, `${path}<${piece.type}:${key ?? ''}>`, [...within, piece], seen)]
}

/** What `node` shows now. What left the screen forgets what it kept. */
export function onScreen(node: ReactNode): Piece[] {
  for (let i = 0; i < 10; i++) {
    changed = false
    effects = []
    const seen = new Set<string>()
    const pieces = draw(node, '', [], seen)
    for (const path of kept.keys()) if (!seen.has(path)) kept.delete(path)
    for (const run of effects) run()
    if (!changed) return pieces
  }
  throw new Error('It never stops drawing')
}

export function clearScreen(): void {
  kept = new Map()
}
