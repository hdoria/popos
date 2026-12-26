// What a page's reader asks before it goes on (src/server/document-reader.ts), the same for a link of the wiki and for a
// page an agent opens. A page may wait long for its turn and be long in coming, so the answer is always the one of now.
import type { DestinationRules } from "../../shared/destinations";

// The team's list as it is now, which the reader follows from here on, at each redirect too. Undefined: the page may
// not be read any more.
export type Reach = () => Promise<DestinationRules | undefined>;

// What `read` comes to with `reach`. When asking failed, that is what is thrown: a reader says no more than that nothing
// came of the page, and the database's trouble would pass for the site's.
export async function readWithin<T>(
  reach: Reach,
  read: (reach: Reach) => Promise<T>
): Promise<T> {
  const failed: unknown[] = [];
  const [came] = await Promise.allSettled([
    read(async () => {
      try {
        return await reach();
      } catch (error) {
        failed.push(error);
        throw error;
      }
    }),
  ]);
  if (failed.length > 0) {
    throw failed[0];
  }
  if (came.status === "rejected") {
    throw came.reason;
  }
  return came.value;
}
