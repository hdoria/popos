// Provisioned once by the operator. A link has its own login and tables in this
// installation's database. The application role never needs DDL privileges.
import type { Pool } from 'pg'
import { INSTALLATION_ID } from './revocations'
import { transaction } from './transaction'

export function linkSchema(numberId: string): string {
  // This identifier becomes both a schema and a role name in SQL.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(numberId)) throw new Error('Invalid WhatsApp link ID')
  return 'wa_' + numberId.replaceAll('-', '')
}

export async function provisionLink(admin: Pool, installationId: string, numberId: string): Promise<void> {
  if (!INSTALLATION_ID.test(installationId)) throw new Error('Invalid installation ID')
  const name = linkSchema(numberId)
  await transaction(admin, async c => {
    const identity = await c.query('SELECT id FROM meta.installation FOR SHARE')
    if (identity.rowCount !== 1 || identity.rows[0].id !== installationId) throw new Error('Wrong installation')
    const role = await c.query(`
      SELECT 1 FROM pg_roles r
      WHERE r.rolname = $1 AND r.rolcanlogin AND NOT
        (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
        AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid OR roleid = r.oid)
        AND NOT has_database_privilege(r.oid, current_database(), 'CREATE')
        AND NOT EXISTS (
          SELECT 1 FROM pg_namespace n WHERE n.nspname !~ '^pg_' AND (
            has_schema_privilege(r.oid, n.oid, 'CREATE') OR
            (n.nspname ~ '^wa_' AND has_schema_privilege(r.oid, n.oid, 'USAGE'))
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE n.nspname IN ('public', 'meta') AND t.relkind IN ('r', 'p', 'v', 'm')
          AND (has_table_privilege(r.oid, t.oid, 'DELETE,TRUNCATE,TRIGGER')
            OR has_any_column_privilege(r.oid, t.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
        )`, [name])
    if (!role.rowCount) throw new Error('A dedicated login with no other grants is required')
    const database = (await c.query('SELECT quote_ident(current_database()) AS name')).rows[0].name
    // A second attempt must fail, never take over an existing link or reset its identity.
    await c.query(`CREATE SCHEMA ${name}`)
    await c.query(`REVOKE ALL ON SCHEMA ${name} FROM PUBLIC`)
    await c.query(`CREATE TABLE ${name}.session_identity (
      installation_id text NOT NULL, number_id text NOT NULL
    )`)
    await c.query(`INSERT INTO ${name}.session_identity VALUES ($1, $2)`, [installationId, numberId])
    await c.query(`GRANT CONNECT ON DATABASE ${database} TO ${name}`)
    await c.query(`GRANT USAGE, CREATE ON SCHEMA ${name} TO ${name}`)
    await c.query(`GRANT SELECT ON ${name}.session_identity TO ${name}`)
  })
}
