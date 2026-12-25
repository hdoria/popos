import type { Pool } from 'pg'
import type { replyReceipts } from './schema'

export type ReplyReceipt = typeof replyReceipts.$inferInsert

// A service call can have cost even if its answer may no longer be published.
// One short statement locks the parent against a concurrent purge. A purge that
// won leaves nothing to insert, and a repeated write keeps the original receipt.
export async function recordReplyReceipt(pool: Pool, receipt: ReplyReceipt): Promise<void> {
  const { replyId, round, provider, account, model, tokens, ms, tool, status, calls } = receipt
  await pool.query(
    `INSERT INTO reply_receipts (reply_id, round, model, tokens, ms, tool, status, provider, account, calls)
     SELECT id, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb FROM agent_replies WHERE id = $1 FOR KEY SHARE
     ON CONFLICT (reply_id, round) DO NOTHING`,
    [replyId, round, model, tokens ?? null, ms, tool ?? null, status, provider ?? null, account ?? null, calls ? JSON.stringify(calls) : null]
  )
}
