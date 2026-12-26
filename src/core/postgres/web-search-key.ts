// The installation's one key at the search service, sealed as web-search.ts leaves it. By itself, so that what only asks
// whether there is one (agents.ts) doesn't take what searches along.
import type { Tx } from "./drizzle";
import { webSearch } from "./schema";

export type SearchKey = typeof webSearch.$inferSelect;

export async function searchKeyIn(db: Tx): Promise<SearchKey | undefined> {
  const [row] = await db.select().from(webSearch);
  return row;
}

// Whether there is a key at all, whatever became of it: without one no agent is let search.
export const hasSearchKey = async (db: Tx): Promise<boolean> =>
  (await searchKeyIn(db)) !== undefined;
