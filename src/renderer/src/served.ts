// What the server this page talks to answers (Snapshot.postgres): on PostgreSQL only the methods it lists, so the
// app neither calls the others nor offers what needs them; elsewhere (the SQLite core, the desktop) everything.
// Set from the opening, before anything is drawn. A module that adds methods on PostgreSQL brings its screens back
// by listing them, with nothing to change here.
import type { Method, Snapshot } from '../../shared/rpc'

let zone: string | undefined
export const serverTimeZone = (): string | undefined => zone

let methods: ReadonlySet<Method> | null = null

// Whether agents have a voice in calls here (docs/adr/0019).
let voiced = false
export const agentsSpeak = (): boolean => voiced

export function setServed(snap: Pick<Snapshot, 'postgres'>): void {
  zone = snap.postgres ? (snap.postgres.timeZone ?? 'UTC') : undefined
  methods = snap.postgres ? new Set(snap.postgres.methods) : null
  voiced = snap.postgres?.agentVoice === true
}

// Whether every one of these methods answers here.
export const serves = (...need: Method[]): boolean => !methods || need.every((m) => methods!.has(m))

// Whether this page is on an installation whose data is in PostgreSQL.
export const onPostgres = (): boolean => methods !== null
