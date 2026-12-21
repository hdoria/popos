// Used both at deletion and when replaying a deletion against an older copy.
// Keep board items unavailable until their owner explicitly picks another destination.
import { eq } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { drizzleOn } from './drizzle'
import { conversations } from './schema'
import { preserveTaskDestination } from './tasks'

export async function eraseConversation(c: PoolClient, id: string): Promise<void> {
  await preserveTaskDestination(c, id)
  await drizzleOn(c).delete(conversations).where(eq(conversations.id, id))
}
