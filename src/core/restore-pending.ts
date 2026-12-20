import { existsSync } from 'node:fs'
import { join } from 'node:path'

// Whether a confirmed restore is waiting in the data directory: the markers restore.ts publishes before it moves
// anything. Apart from restore.ts, so the server reads them without opening SQLite.
export const restoreDir = (dataDir: string): string => join(dataDir, 'restore')
export const locked = (dir: string): boolean => existsSync(join(dir, 'ready.json')) || existsSync(join(dir, 'finish.json'))
export const restorePending = (dataDir: string): boolean => locked(restoreDir(dataDir))
