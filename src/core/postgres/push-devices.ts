// The devices a person asked to be told on while the app is closed, and which
// of them a message is for (docs/postgres-push.md). A device is the key it
// signed in with (devices.ts): once that key ends, or its person is removed,
// its row is gone too, in the same transaction.
import { and, eq, ne } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import type { Lang } from "../../shared/lang";
import { isLang, SOURCE_LANG } from "../../shared/lang";
import type { PushLevel, PushSubscribed, PushWhy } from "../../shared/push";
import type { NewMessage } from "../message-routing";
import type { PushAddress } from "../web-push/send";
import { ownerIdIn, presentPerson } from "./agents";
import { conversationAt } from "./chat";
import { deviceIdFromHash } from "./devices";
import { drizzleOn } from "./drizzle";
import { sees } from "./opening";
import { pushDevices } from "./schema";
import { transaction } from "./transaction";

// The page's own device, and whose it is.
export interface OwnDevice {
  device: string | undefined;
  personId: string;
}

export interface Subscribed extends PushSubscribed {
  lang: Lang;
  level: Exclude<PushLevel, "off">;
}

export interface PushTarget {
  keyHash: string;
  lang: Lang;
  personId: string;
  to: PushAddress;
  why: PushWhy;
}

interface TargetRow extends PushAddress {
  key_hash: string;
  lang: string;
  person_id: string;
  why: PushWhy;
}

// The key a device is, held so that it doesn't end meanwhile: its person first,
// as whoever removes or suspends them does. Someone else's device, or one
// already disconnected, is none.
async function keyOf(
  c: PoolClient,
  { device, personId }: OwnDevice
): Promise<string | undefined> {
  if (device === undefined) {
    return undefined;
  }
  const here = await c.query(
    "SELECT 1 FROM people WHERE id = $1 AND active FOR SHARE",
    [personId]
  );
  if (here.rowCount === 0) {
    return undefined;
  }
  const { rows } = await c.query<{ hash: string }>(
    "SELECT hash FROM person_keys WHERE person_id = $1 ORDER BY hash FOR SHARE",
    [personId]
  );
  return rows.find(({ hash }) => deviceIdFromHash(hash) === device)?.hash;
}

const READ = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";

// Whom a message waits for: whoever has it to read, and whoever its agent
// asked something of, who may not be told of the message itself (a routine's).
// On all their devices, or on the one named.
const TARGETS = `WITH asked AS (
  SELECT person_id, min(why) AS why FROM (
    SELECT t.requested_by AS person_id, 'approval' AS why
      FROM agent_replies r JOIN tool_approvals t ON t.reply_id = r.id
     WHERE r.answer_id = $1 AND t.status = 'pending'
    UNION ALL
    SELECT requested_by, 'question' FROM agent_questions
     WHERE message_id = $1 AND status = 'open'
  ) AS open GROUP BY person_id
), told AS (
  SELECT p.id, COALESCE(a.why, n.why, CASE
    WHEN (c.pair OR c.kind = 'dm') AND m.author_kind IN ('person', 'agent') THEN 'direct'
    ELSE 'message'
  END) AS why
    FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    JOIN people p ON p.active AND (
      p.id IN (SELECT person_id FROM unread WHERE message_id = $1) OR p.id IN (SELECT person_id FROM asked)
    )
    LEFT JOIN asked a ON a.person_id = p.id
    LEFT JOIN message_notices n ON n.message_id = m.id AND n.person_id = p.id
   WHERE m.id = $1 AND m.deleted_at IS NULL
)
SELECT d.key_hash, d.endpoint, d.p256dh, d.auth, d.lang, k.person_id, told.why
  FROM told
  JOIN person_keys k ON k.person_id = told.id
  JOIN push_devices d ON d.key_hash = k.hash
 WHERE (d.level = 'all' OR told.why <> 'message') AND ($2::text IS NULL OR d.key_hash = $2)
 ORDER BY d.key_hash`;

async function targetsOf(
  c: Pool | PoolClient,
  messageId: string,
  keyHash: string | null
): Promise<PushTarget[]> {
  const { rows } = await c.query<TargetRow>(TARGETS, [messageId, keyHash]);
  return rows.map(({ auth, endpoint, p256dh, ...row }) => ({
    keyHash: row.key_hash,
    lang: isLang(row.lang) ? row.lang : SOURCE_LANG,
    personId: row.person_id,
    to: { auth, endpoint, p256dh },
    why: row.why,
  }));
}

export class PostgresPushDevices {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async level({ device, personId }: OwnDevice): Promise<PushLevel> {
    const { rows } = await this.#pool.query<{
      key_hash: string;
      level: PushLevel;
    }>(
      `SELECT d.key_hash, d.level FROM push_devices d JOIN person_keys k ON k.hash = d.key_hash
        WHERE k.person_id = $1`,
      [personId]
    );
    const own = rows.find((r) => deviceIdFromHash(r.key_hash) === device);
    return own?.level ?? "off";
  }

  // False when the device is no longer one of theirs. A browser has one
  // address: whoever was signed in there before is told nothing more on it.
  async set(own: OwnDevice, p: Subscribed, now: number): Promise<boolean> {
    return await transaction(this.#pool, async (c) => {
      const keyHash = await keyOf(c, own);
      if (keyHash === undefined) {
        return false;
      }
      const { auth, endpoint, lang, level, p256dh } = p;
      const row = { at: now, auth, endpoint, lang, level, p256dh };
      const db = drizzleOn(c);
      await db
        .delete(pushDevices)
        .where(
          and(
            eq(pushDevices.endpoint, endpoint),
            ne(pushDevices.keyHash, keyHash)
          )
        );
      await db
        .insert(pushDevices)
        .values({ keyHash, ...row })
        .onConflictDoUpdate({ set: row, target: pushDevices.keyHash });
      return true;
    });
  }

  async clear(own: OwnDevice): Promise<void> {
    await transaction(this.#pool, async (c) => {
      const keyHash = await keyOf(c, own);
      if (keyHash !== undefined) {
        await drizzleOn(c)
          .delete(pushDevices)
          .where(eq(pushDevices.keyHash, keyHash));
      }
    });
  }

  async targets(messageId: string): Promise<PushTarget[]> {
    return await targetsOf(this.#pool, messageId, null);
  }

  // The same device as it is to be told of that now, if it still is, asked
  // right before each notice leaves. While it waited, the device may have ended
  // or the message been read or deleted, and its person may no longer read that
  // conversation: losing it leaves what they had unread there. Why may be
  // another too: once an approval is decided, its message is one like the rest.
  async still(
    { conversationId, id }: Pick<NewMessage, "conversationId" | "id">,
    { keyHash, personId, to }: PushTarget
  ): Promise<PushTarget | undefined> {
    return await transaction(
      this.#pool,
      async (c): Promise<PushTarget | undefined> => {
        const targets = await targetsOf(c, id, keyHash);
        const now = targets.find((o) => o.to.endpoint === to.endpoint);
        if (now === undefined) {
          return undefined;
        }
        const person = await presentPerson(c, personId);
        const conversation = await conversationAt(c, conversationId);
        return person !== undefined &&
          conversation !== undefined &&
          sees(person, conversation, await ownerIdIn(c))
          ? now
          : undefined;
      },
      READ
    );
  }

  // The service says nobody is at that address. One the browser gave
  // meanwhile stays.
  async forget(keyHash: string, endpoint: string): Promise<void> {
    await this.#pool.query(
      "DELETE FROM push_devices WHERE key_hash = $1 AND endpoint = $2",
      [keyHash, endpoint]
    );
  }
}
