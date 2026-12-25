// Used both at deletion and when replaying a deletion against an older copy.
// A call there is over, and its row stays until its room is gone (calls.ts).
// Keep board items unavailable until their owner explicitly picks another destination.
import { eq } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { callIn, markEnding } from './call-store'
import { drizzleOn } from './drizzle'
import { conversations } from './schema'
import { preserveTaskDestination } from './tasks'

export async function eraseConversation(c: PoolClient, id: string): Promise<void> {
  await preserveTaskDestination(c, id)
  const call = await callIn(c, id)
  if (call) {
    await markEnding(c, call.id)
  }
  await drizzleOn(c).delete(conversations).where(eq(conversations.id, id))
}
