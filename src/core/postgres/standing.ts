// What each person may do at one point, kept apart from the copies of the database (docs/backup.md). ops/backup.ts reads
// it on a host without node_modules, so nothing here may import a package at run time.
import type { Role } from '../../shared/types'

// What a person could do at some later point than the copy. The registry leaves this out, so ops/backup.ts keeps it
// beside each registry copy.
export interface Standing {
  id: string
  role: Role
  removed: boolean
  purged: boolean
  roles: string[]
  access: unknown
}

// Every person's standing, for `Standing[]`. jsonb compares by its text, which PostgreSQL writes one way only.
export const STANDING_SQL = `SELECT p.id, p.role, p.removed_at IS NOT NULL AS removed, p.purged_at IS NOT NULL AS purged, p.access,
  ARRAY(SELECT role_id FROM person_roles r WHERE r.person_id = p.id ORDER BY 1) AS roles FROM people p ORDER BY p.id`
