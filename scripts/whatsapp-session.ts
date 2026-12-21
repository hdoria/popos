// One-time operator command. The login must already exist. See docs/postgres-whatsapp.md.
import pg from 'pg'
import { provisionLink } from '../src/core/postgres/whatsapp-session'

async function main(): Promise<void> {
  const url = process.env['TUCANO_DATABASE_MIGRATION_URL']
  const installation = process.env['TUCANO_INSTALLATION_ID']
  const number = process.argv[2]
  if (!url || !installation || !number || process.argv.length !== 3) {
    throw new Error('Missing settings')
  }
  const admin = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 5000 })
  try {
    await provisionLink(admin, installation, number)
    console.log('Created the WhatsApp session schema.')
  } finally {
    await admin.end()
  }
}

main().catch(() => {
  console.error('Cannot create the session. Check the installation, link ID, dedicated login and migration credentials.')
  process.exitCode = 1
})
