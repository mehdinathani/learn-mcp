import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { applyAuthSchema } from "./schema";
import { forTenant } from "../src/db";
import { resolveTenant } from "../src/tenant";

/**
 * The tenant router: an enterprise company's context names its own Hyperdrive
 * binding, and `forTenant` opens the transaction on that database. The same
 * company id in the shared database must not see the row written to the
 * dedicated one.
 */

const RUN_ID = crypto.randomUUID();
const ENTERPRISE_ORG = crypto.randomUUID();
const ENTERPRISE_USER = `router-user-${RUN_ID}`;
const ENTERPRISE_EMAIL = `router-${RUN_ID}@test.test`;
const MARKER_EMAIL = `router-marker-${RUN_ID}@test.test`;

beforeAll(async () => {
  await applyAuthSchema(env.AUTH_DB);
  const now = new Date().toISOString();

  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?1, ?2, ?3, 0, ?4, ?4)`,
    ).bind(ENTERPRISE_USER, "Router User", ENTERPRISE_EMAIL, now),
    env.AUTH_DB.prepare(
      `INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, ?2, ?3, ?4)`,
    ).bind(ENTERPRISE_ORG, "Router Enterprise", `router-${RUN_ID.slice(0, 8)}`, now),
    env.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?1, ?2, ?3, 'admin', ?4)`,
    ).bind(crypto.randomUUID(), ENTERPRISE_ORG, ENTERPRISE_USER, now),
    env.AUTH_DB.prepare(
      `INSERT INTO tenants (org_id, tier, database_binding, createdAt, updatedAt)
       VALUES (?1, 'enterprise', 'HYPERDRIVE_ENTERPRISE', ?2, ?2)`,
    ).bind(ENTERPRISE_ORG, now),
  ]);
});

afterAll(async () => {
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`DELETE FROM organization WHERE id = ?1`).bind(ENTERPRISE_ORG),
    env.AUTH_DB.prepare(`DELETE FROM user WHERE id = ?1`).bind(ENTERPRISE_USER),
  ]);
});

describe("tenant router", () => {
  it("resolves an enterprise tenant and its binding from the tenants table", async () => {
    expect(await resolveTenant(ENTERPRISE_USER, ENTERPRISE_ORG)).toEqual({
      orgId: ENTERPRISE_ORG,
      userId: ENTERPRISE_USER,
      role: "admin",
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    });
  });

  it("routes a tenant to the database its binding names", async () => {
    const tenant = await resolveTenant(ENTERPRISE_USER, ENTERPRISE_ORG);
    expect(tenant).toBeTruthy();

    try {
      await forTenant(tenant!, async (db) => {
        await db.query(
          `insert into customers (org_id, name, email, city) values ($1, $2, $3, $4)`,
          [ENTERPRISE_ORG, "Router Marker", MARKER_EMAIL, "Karachi"],
        );
      });

      // The same org id read through the shared database finds nothing: the
      // row exists only in the dedicated database the context names.
      const shared = await forTenant(ENTERPRISE_ORG, (db) =>
        db.query(`select 1 from customers where org_id = $1 and email = $2`, [
          ENTERPRISE_ORG,
          MARKER_EMAIL,
        ]),
      );
      expect(shared.rowCount).toBe(0);

      const dedicated = await forTenant(tenant!, (db) =>
        db.query(`select 1 from customers where org_id = $1 and email = $2`, [
          ENTERPRISE_ORG,
          MARKER_EMAIL,
        ]),
      );
      expect(dedicated.rowCount).toBe(1);
    } finally {
      await forTenant(tenant!, (db) =>
        db.query(`delete from customers where org_id = $1 and email = $2`, [
          ENTERPRISE_ORG,
          MARKER_EMAIL,
        ]),
      );
    }
  });
});
