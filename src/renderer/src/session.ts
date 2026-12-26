// Use the workspace and viewer together. A replacement snapshot must never inherit another user's position.
let scope = ''
export function scopeSession(workspace: string | undefined, viewer: string): void {
  scope = workspace ? JSON.stringify([workspace, viewer]) : ''
}

// The workspace and viewer what is kept is scoped to ('' on a server's page, where the address is the workspace).
export const sessionScope = (): string => scope

export function readSession(key: string): string {
  try { return scope && (localStorage.getItem(scope + key) ?? '') } catch { return '' }
}

export function writeSession(key: string, value: string): void {
  try { if (scope) localStorage.setItem(scope + key, value) } catch { /* Storage may be disabled or full. */ }
}

// When the bell's list was last open. Kept on a server's page too, where the address is the workspace.
export const noticesKey = (viewer: string): string => `${scope || JSON.stringify(['', viewer])}notices`
export function readNoticesSeen(key: string): number | undefined {
  try {
    return Number(localStorage.getItem(key)) || undefined
  } catch {
    return undefined
  }
}
export function writeNoticesSeen(key: string, at: number): void {
  try {
    localStorage.setItem(key, String(at))
  } catch {
    // Storage may be disabled or full.
  }
}

// `at` and `next`: when it was said and the row after it, for when it is not there any more (return-place.ts).
export type Position = { id: string; offset: number; at?: number; next?: string }
export function readingPosition(key: string): Position | undefined {
  try {
    const value = JSON.parse(readSession('reading') || '{}')[key]
    if (typeof value?.id === 'string' && Number.isFinite(value.offset)) return value
  } catch { /* Discard stale formats. */ }
}

export function rememberReading(key: string, el: HTMLElement, atOf: (id: string) => number | undefined): void {
  if (!scope || !el.clientHeight) return
  const top = el.getBoundingClientRect().top
  const rows = Array.from(el.querySelectorAll<HTMLElement>(':scope > [data-id]'))
  const at = rows.findIndex((r) => r.getBoundingClientRect().bottom > top)
  const row = el.scrollHeight - el.scrollTop - el.clientHeight > 60 && rows[at]
  let saved: Record<string, Position> = {}
  try { saved = JSON.parse(readSession('reading') || '{}') ?? {} } catch { /* Start fresh. */ }
  const next = Object.fromEntries(Object.entries(saved).filter(([id]) => key !== id).slice(-39))
  if (row && row.dataset.id) next[key] = { id: row.dataset.id, offset: row.getBoundingClientRect().top - top, at: atOf(row.dataset.id), next: rows[at + 1]?.dataset.id }
  writeSession('reading', JSON.stringify(next))
}

export function restoredIds(key: string, available: { id: string; archived?: boolean }[]): string[] {
  const valid = new Set(available.filter((c) => !c.archived).map((c) => c.id))
  try {
    const ids = JSON.parse(readSession(key))
    return Array.isArray(ids) ? [...new Set<string>(ids.filter((id) => valid.has(id)))] : []
  } catch { return [] }
}
