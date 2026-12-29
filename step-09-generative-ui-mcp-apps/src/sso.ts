import { env } from "cloudflare:workers";

/**
 * Reads for per-company single sign-on (step 7, instruction 6).
 *
 * The providers themselves live in Better Auth's `ssoProvider` table in D1.
 * These helpers only read the parts the server needs: which company an SSO
 * sign-in belongs to, and the list an admin page shows (never the client
 * secret).
 */

export type SsoProviderSummary = {
  providerId: string;
  issuer: string;
  domain: string;
};

/** The company linked to the SSO account a user just signed in with. */
export async function ssoOrganizationForUser(userId: string): Promise<string | null> {
  const row = await env.AUTH_DB.prepare(
    `SELECT p.organizationId AS orgId
       FROM account a JOIN ssoProvider p ON p.providerId = a.providerId
      WHERE a.userId = ?1 AND p.organizationId IS NOT NULL
      ORDER BY a.createdAt DESC
      LIMIT 1`,
  )
    .bind(userId)
    .first<{ orgId: string }>();
  return row?.orgId ?? null;
}

/** Makes a company the active one on the user's newest session. */
export async function setLatestSessionCompany(userId: string, orgId: string): Promise<void> {
  await env.AUTH_DB.prepare(
    `UPDATE session SET activeOrganizationId = ?1
      WHERE id = (
        SELECT id FROM session WHERE userId = ?2
         ORDER BY createdAt DESC, expiresAt DESC
         LIMIT 1
      )`,
  )
    .bind(orgId, userId)
    .run();
}

/** The SSO providers linked to one company, for the admin page. */
export async function listSsoProviders(orgId: string): Promise<SsoProviderSummary[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT providerId, issuer, domain
       FROM ssoProvider
      WHERE organizationId = ?1
      ORDER BY providerId`,
  )
    .bind(orgId)
    .all<SsoProviderSummary>();
  return results ?? [];
}
