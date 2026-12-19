// Copying an installation of the PostgreSQL proof and restoring it in a new, empty root (docs/postgres-restore.md).
// Needs Docker; nothing else is installed.
//   npx -y tsx@4.23.16 scripts/postgres-restore.ts backup <alpha|beta> <copy dir>                 copy one installation at one point
//   npx -y tsx@4.23.16 scripts/postgres-restore.ts restore <copy dir> <new root> <registry dir>   restore it on a server of its own
//   npx -y tsx@4.23.16 scripts/postgres-restore.ts check <restored root>                           start it as its server would
//   npx -y tsx@4.23.16 scripts/postgres-restore.ts rekey <restored root> <person id> <key file>    a new key for a person still here
//   npx -y tsx@4.23.16 scripts/postgres-restore.ts discard <copy dir>                              remove a copy
// The copy is taken from the proof in .postgres-proof/ at the repository root, or in POSTGRES_PROOF_ROOT. Both
// the copy directory and the new root must not exist yet. Restoring needs the directory of the installation's
// revocation registry (by default <proof root>-revocations/, apart from the copy): there is no way to restore
// without it. The restored installation's keys open nothing; rekey writes one new key to a file that must not
// exist yet, readable by its owner alone, and never prints it. Remove a restored root with
// POSTGRES_PROOF_ROOT=<root> npx -y tsx@4.23.16 scripts/postgres-proof.ts clean.
import { rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backupInstallation, discardBackup, reissueKey, restoreBackup } from '../test/helpers/postgres-backup'
import { INSTALLATIONS, loadProof, startInstallation } from '../test/helpers/postgres-proof'

const root = resolve(process.env['POSTGRES_PROOF_ROOT'] || join(fileURLToPath(new URL('..', import.meta.url)), '.postgres-proof'))

// The number of rows in each table, as the application's role reads them.
async function rows(restored: string): Promise<void> {
  const name = checkName(restored)
  const installation = loadProof(restored, [name])[0]!
  const pool = await startInstallation(installation)
  try {
    const { rows: version } = await pool.query<{ server_version: string }>('SHOW server_version')
    console.log(`${installation.name}: installation ${installation.identity.id} started on PostgreSQL ${version[0]!.server_version}, port ${installation.port}`)
    const { rows: tables } = await pool.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")
    for (const { name: table } of tables) {
      const { rows: n } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM public."${table.replace(/"/g, '""')}"`)
      console.log(`  ${table}: ${n[0]!.n} rows`)
    }
  } finally {
    await pool.end()
  }
}

// The installation a restored root holds: the one whose files are there.
function checkName(restored: string): string {
  for (const name of INSTALLATIONS) {
    try {
      loadProof(restored, [name])
      return name
    } catch {
      // Not this one.
    }
  }
  throw new Error(`${restored} holds no usable installation`)
}

const [command, first, second, third] = process.argv.slice(2)
try {
  if (command === 'backup' && first && second) {
    const manifest = await backupInstallation(root, first, second)
    const rowsCopied = Object.values(manifest.tables).reduce((n, t) => n + t.rows, 0)
    console.log(`Copied ${first} (installation ${manifest.installation.id}, revocation registry ${manifest.registry}) from PostgreSQL ${manifest.serverVersion} to ${resolve(second)}`)
    console.log(`  ${Object.keys(manifest.tables).length} tables, ${rowsCopied} rows, migrations ${manifest.migrations.map((m) => m.version).join(', ')}`)
    for (const [file, { bytes }] of Object.entries(manifest.files)) console.log(`  ${file}: ${bytes} bytes`)
  } else if (command === 'restore' && first && second && third) {
    const report = await restoreBackup(first, second, third)
    const { timings: t } = report
    console.log(`Restored ${report.installation.name} (installation ${report.installation.identity.id}) in ${report.root} on PostgreSQL ${report.serverVersion}`)
    console.log(`  container ${report.installation.container}, volume ${report.installation.volume}, port ${report.installation.port}`)
    console.log(`  ${report.applied.length ? `applied migrations ${report.applied.join(', ')}` : 'schema already up to date'}`)
    console.log(`  revocations taken away again: ${report.reapplied.length}; keys that open nothing now: ${report.keysRevoked}; invites taken back: ${report.invitesRevoked}`)
    console.log(`  ${t.total} ms: check ${t.check}, server ${t.server}, pg_restore ${t.restore}, verify and open ${t.verify}`)
  } else if (command === 'check' && first) {
    await rows(first)
  } else if (command === 'rekey' && first && second && third) {
    // The file is written before the key is committed: a file that exists or can't be written makes no key. If
    // the commit fails after it, the file holds a key that opens nothing, and is removed.
    const file = resolve(third)
    let wrote = false
    try {
      await reissueKey(first, checkName(first), second, (key) => {
        writeFileSync(file, key + '\n', { mode: 0o600, flag: 'wx' })
        wrote = true
      })
    } catch (error) {
      if (wrote) rmSync(file, { force: true })
      throw error
    }
    console.log(`Wrote a new key for ${second} to ${file}`)
  } else if (command === 'discard' && first) {
    discardBackup(first)
    console.log(`Removed the copy in ${resolve(first)}`)
  } else {
    console.error('Usage: npx -y tsx@4.23.16 scripts/postgres-restore.ts backup <alpha|beta> <copy dir> | restore <copy dir> <new root> <registry dir> | check <restored root> | rekey <restored root> <person id> <key file> | discard <copy dir>')
    process.exitCode = 2
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
