// Whose account at the company's provider is whose here (docs/adr/0014), as the
// paths that end access need it. Who may sign in with one is in
// company-sign-in.ts.
import type { PoolClient } from "pg";

// Whether there was one.
export async function forgetCompanyAccount(
  c: PoolClient,
  personId: string
): Promise<boolean> {
  const { rowCount } = await c.query(
    "DELETE FROM company_accounts WHERE person_id = $1",
    [personId]
  );
  return rowCount === 1;
}

// Whether an account there is someone's here, who may come in or not.
export async function companyAccountTaken(
  c: PoolClient,
  account: { issuer: string; subject: string }
): Promise<boolean> {
  const { rowCount } = await c.query(
    "SELECT 1 FROM company_accounts WHERE issuer = $1 AND subject = $2",
    [account.issuer, account.subject]
  );
  return rowCount === 1;
}
