/**
 * The auth database's schema for tests, in migration order.
 *
 * Tests run in a fresh local D1 database each time and apply the committed
 * migrations themselves, the same way `cf d1 migrations apply` does for the
 * deployed one. Keep this list in migration order when a new D1 migration is
 * added.
 */
import authSchemaSql from "../migrations/0001_auth.sql?raw";
import tenantsSchemaSql from "../migrations/0002_tenants.sql?raw";
import ssoSchemaSql from "../migrations/0003_sso.sql?raw";

export async function applyAuthSchema(db: D1Database): Promise<void> {
  await db.exec(authSchemaSql);
  // D1's `exec` treats each line as a statement, so flatten the multi-line
  // migration and drop the comment header before running it.
  await db.exec(tenantsSchemaSql.replace(/^\s*\/\*[\s\S]*?\*\//, "").replace(/\s+/g, " "));
  await db.exec(ssoSchemaSql.replace(/^\s*\/\*[\s\S]*?\*\//, "").replace(/\s+/g, " "));
}
