import { existsSync } from 'node:fs'
import { join } from 'node:path'

// Older installations left one of these markers while replacing the SQLite files.
// PostgreSQL startup must stop until the operator resolves the pending restore.
export function restorePending(dataDir: string): boolean {
  const dir = join(dataDir, 'restore')
  return existsSync(join(dir, 'ready.json')) || existsSync(join(dir, 'finish.json'))
}
