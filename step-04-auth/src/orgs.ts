import { env } from "cloudflare:workers";

/**
 * Companies (tenants) for step 4.
 *
 * Every user belongs to a company and holds a role in it. The company is never
 * an argument a tool accepts: it comes from the signed-in user, resolved here
 * from the auth database on every request, so a removed or demoted person loses
 * access on their next call rather than at their next sign-in.
 */

export type Tenant = {
  userId: string;
  orgId: string;
  role: "admin" | "member";
};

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
  const existing = await env.AUTH_DB.prepare(
    `SELECT organizationId FROM member WHERE userId = ?1 LIMIT 1`,
  )
    .bind(userId)
    .first<MembershipRow>();

  if (existing) {
    await setActiveCompany(sessionId, existing.organizationId);
    return;
  }

  const user = await env.AUTH_DB.prepare(`SELECT name, email FROM user WHERE id = ?1`)
    .bind(userId)
    .first<{ name: string | null; email: string }>();

  const label = (user?.name ?? user?.email ?? "Personal").trim() || "Personal";
  const orgId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const now = new Date().toISOString();

  // A slug has to be unique and URL-safe; the id is ours, so use it.
  const slug = `company-${orgId.slice(0, 8)}`;

  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `INSERT INTO organization (id, name, slug, createdAt) VALUES (?1, ?2, ?3, ?4)`,
    ).bind(orgId, `${label}'s company`, slug, now),
    env.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?1, ?2, ?3, ?4, ?5)`,
    ).bind(memberId, orgId, userId, "admin", now),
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

/**
 * The company and role for one verified token, read fresh from the database.
 *
 * The token says which company the user chose; this checks they still belong to
 * it and returns their current role. A token for a company they have left is
 * refused, which is what makes removal effective on the next call.
 */
export async function resolveTenant(userId: string, orgId: string | null): Promise<Tenant | null> {
  if (!orgId) return null;

  const row = await env.AUTH_DB.prepare(
    `SELECT organizationId, role FROM member WHERE userId = ?1 AND organizationId = ?2 LIMIT 1`,
  )
    .bind(userId, orgId)
    .first<MembershipRow>();

  if (!row) return null;

  return {
    userId,
    orgId: row.organizationId,
    role: row.role === "admin" ? "admin" : "member",
  };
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
