import { env } from "cloudflare:workers";
import { ssoOrganizationForUser } from "./sso";

/**
 * Company creation and membership reads for the D1 auth database.
 *
 * Every user belongs to a company and holds a role in it. The per-request
 * tenant context, including membership and role re-checks, lives in
 * `tenant.ts`.
 */

type MembershipRow = {
  organizationId: string;
  role: string;
};

/**
 * Creates the user's own company the first time they sign in, makes them its
 * admin, and makes it the session's active company so the JWT carries it.
 *
 * Safe to call on every sign-in: it does nothing once a membership exists. The
 * two writes are one D1 batch, so a half-created company cannot survive.
 */
export async function attachPersonalCompany(userId: string, sessionId: string): Promise<void> {
  const now = new Date().toISOString();

  const existing = await env.AUTH_DB.prepare(
    `SELECT organizationId FROM member WHERE userId = ?1 LIMIT 1`,
  )
    .bind(userId)
    .first<MembershipRow>();

  if (existing) {
    // Existing companies from an earlier step get their registry row on their
    // next sign-in; INSERT OR IGNORE never overwrites an enterprise choice.
    await env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO tenants (org_id, tier, database_binding, createdAt, updatedAt)
       VALUES (?1, 'shared', 'HYPERDRIVE', ?2, ?2)`,
    )
      .bind(existing.organizationId, now)
      .run();
    await setActiveCompany(sessionId, existing.organizationId);
    return;
  }

  // Staff signing in through their company's SSO provider are provisioned
  // into that company as members right after the session is created. Point the
  // session at that company and skip a personal company, so they land in the
  // company whose identity provider they used.
  const ssoOrgId = await ssoOrganizationForUser(userId);
  if (ssoOrgId) {
    await setActiveCompany(sessionId, ssoOrgId);
    return;
  }

  const user = await env.AUTH_DB.prepare(`SELECT name, email FROM user WHERE id = ?1`)
    .bind(userId)
    .first<{ name: string | null; email: string }>();

  const label = (user?.name ?? user?.email ?? "Personal").trim() || "Personal";
  const orgId = crypto.randomUUID();
  const memberId = crypto.randomUUID();

  // A slug has to be unique and URL-safe; the id is ours, so use it.
  const slug = `company-${orgId.slice(0, 8)}`;

  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, ?2, ?3, ?4)`,
    ).bind(orgId, `${label}'s company`, slug, now),
    env.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, ?4, ?5)`,
    ).bind(memberId, orgId, userId, "admin", now),
    env.AUTH_DB.prepare(
      `INSERT INTO tenants (org_id, tier, database_binding, createdAt, updatedAt)
       VALUES (?1, 'shared', 'HYPERDRIVE', ?2, ?2)`,
    ).bind(orgId, now),
  ]);

  await setActiveCompany(sessionId, orgId);
}

async function setActiveCompany(sessionId: string, orgId: string): Promise<void> {
  await env.AUTH_DB.prepare(
    `UPDATE session SET activeOrganizationId = ?1 WHERE id = ?2 AND activeOrganizationId IS NOT ?1`,
  )
    .bind(orgId, sessionId)
    .run();
}

/** The company's members, for the admin-only tool. */
export async function listCompanyMembers(
  orgId: string,
): Promise<{ userId: string; email: string; role: string }[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT m.userId AS userId, u.email AS email, m.role AS role
       FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ?1
      ORDER BY u.email`,
  )
    .bind(orgId)
    .all<{ userId: string; email: string; role: string }>();

  return results ?? [];
}

export type UserCompany = {
  orgId: string;
  name: string;
  slug: string;
  role: string;
};

/**
 * Every company the user belongs to, for `list_my_companies` and for the
 * post-login company picker. Membership is the only filter: a user never sees a
 * company they are not a member of.
 */
export async function listUserCompanies(userId: string): Promise<UserCompany[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT m.organizationId AS orgId, o.name AS name, o.slug AS slug, m.role AS role
       FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ?1
      ORDER BY o.name, o.id`,
  )
    .bind(userId)
    .all<UserCompany>();

  return results ?? [];
}
