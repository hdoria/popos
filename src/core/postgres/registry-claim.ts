// The start of an installation's revocation registry (revocations.ts), agreed with its database.
import { lstatSync } from "node:fs";

import type { Pool, PoolClient } from "pg";

import type { InstallationIdentity } from "./installation";
import { RevocationLog } from "./revocations";
import { transaction } from "./transaction";

const registryOf = async (admin: PoolClient): Promise<string | undefined> => {
  const { rows } = await admin.query<{ registry: string }>(
    "SELECT registry FROM meta.revocation_registry"
  );
  return rows[0]?.registry;
};

// The installation's registry in `dir`, claimed for its database with the migration credentials (the application
// role only reads meta): started there, and its id recorded in meta.revocation_registry, only while the database
// names none. Once it names one, that one must be in `dir`, whole and this installation's: one missing, damaged,
// started over or of another installation is refused, never replaced. A registry started by a start cut short
// before the database took its id is the one taken. `label` names the installation in what is refused.
export async function claimRegistry(
  pool: Pool,
  identity: InstallationIdentity,
  dir: string,
  label = identity.id
): Promise<RevocationLog> {
  return await transaction(pool, async (admin) => {
    // Two first starts must agree on the file as well as the row, even when neither exists yet.
    await admin.query(
      "LOCK TABLE meta.revocation_registry IN SHARE ROW EXCLUSIVE MODE"
    );
    const named = await registryOf(admin);
    const file = RevocationLog.fileIn(dir, identity.id);
    const there = lstatSync(file, { throwIfNoEntry: false }) !== undefined;
    if (named !== undefined && !there) {
      throw new Error(
        `The revocation registry of ${label} (${named}) is missing from ${dir}; refusing to start another`
      );
    }
    const log = there
      ? RevocationLog.open(dir, identity)
      : RevocationLog.create(dir, identity);
    if (named === undefined) {
      await admin.query(
        "INSERT INTO meta.revocation_registry (registry, created_at) VALUES ($1, $2) ON CONFLICT (singleton) DO NOTHING",
        [log.registry, Date.now()]
      );
    }
    const kept = await registryOf(admin);
    if (kept !== log.registry) {
      throw new Error(
        `The database of ${label} names revocation registry ${String(kept)}, not ${log.registry} in ${dir}; refusing to use it`
      );
    }
    return log;
  });
}
