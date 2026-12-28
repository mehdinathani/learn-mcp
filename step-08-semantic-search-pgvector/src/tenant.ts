import { env } from "cloudflare:workers";

/**
 * The tenant context for one request, resolved from the verified token.
 *
 * The company is never an argument a tool accepts. It comes from the `org`
 * claim in the access token, chosen when the user connected the client. On every
 * request this module checks that the user is still a member of that company
 * and reads their current role from the D1 membership table, so a removed
 * member or a demoted admin loses the changed right on their very next call.
 *
 * The context is resolved once per request and passed to the handler factory,
 * which closes every tool, resource and prompt over it. There is no
 * module-level tenant state.
 */

export type TenantRole = "admin" | "member";

/**
 * Shared companies live in shared tables guarded by row-level security;
 * enterprise companies get their own Neon database and Hyperdrive config. The
 * router added in instruction 4 reads this field, so tool code never does.
 */
export type TenantTier = "shared" | "enterprise";

export type Tenant = {
  orgId: string;
  userId: string;
  role: TenantRole;
  tier: TenantTier;
  /**
   * The Hyperdrive binding the router uses for this company. Shared companies
   * use `HYPERDRIVE`; an enterprise company names its own binding in the
   * `tenants` table. Tools never read this field.
   */
  databaseBinding: string;
};

/**
 * The tenant fields that travel with background work: queue messages, Workflow
 * parameters, tasks and events. It deliberately carries no role or tier: a
 * handler re-checks the user's current membership and role from the database
 * before a consequential action, because those can change while work waits.
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

type MembershipRow = {
  organizationId: string;
  role: string;
  tier: string | null;
  databaseBinding: string | null;
};

export async function resolveTenant(userId: string, orgId: string | null): Promise<Tenant | null> {
  if (!userId || !orgId) return null;

  const row = await env.AUTH_DB.prepare(
    `SELECT m.organizationId AS organizationId,
            m.role AS role,
            t.tier AS tier,
            t.database_binding AS databaseBinding
       FROM member m
       LEFT JOIN tenants t ON t.org_id = m.organizationId
      WHERE m.userId = ?1 AND m.organizationId = ?2
      LIMIT 1`,
  )
    .bind(userId, orgId)
    .first<MembershipRow>();

  if (!row) return null;

  const tier: TenantTier = row.tier === "enterprise" ? "enterprise" : "shared";

  return {
    orgId: row.organizationId,
    userId,
    role: row.role === "admin" ? "admin" : "member",
    tier,
    // A missing registry row is the shared default. An enterprise row names its
    // own binding, so this server can add another dedicated database without a
    // code change.
    databaseBinding:
      row.databaseBinding?.trim() ||
      (tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE"),
  };
}

/** Anything that names a company, such as a Tenant or a TenantEnvelope. */
type HasOrgId = Pick<Tenant, "orgId">;

function assertOrgId(orgId: string): void {
  if (typeof orgId !== "string" || orgId.trim() === "") {
    throw new Error("A tenant-scoped name needs a non-empty orgId.");
  }
}

/**
 * Builds a tenant-scoped name: `org:<orgId>:<parts joined by colons>`.
 *
 * Every KV key, cache key and log field that belongs to one company must start
 * with this prefix. Two companies can then never share an entry, even if they
 * use the same part, such as "settings".
 */
export function tenantKey(ctx: HasOrgId, ...parts: string[]): string {
  assertOrgId(ctx.orgId);
  if (parts.length === 0) {
    throw new Error("tenantKey needs at least one key part.");
  }
  for (const part of parts) {
    if (typeof part !== "string" || part.length === 0 || part.includes(":")) {
      throw new Error("tenantKey parts must be non-empty strings without ':'.");
    }
  }
  return `org:${ctx.orgId}:${parts.join(":")}`;
}

/**
 * The Durable Object name for a user's own state: `org:<orgId>:user:<userId>`.
 * A company and a user both appear in the name, so two users in the same
 * company and the same user in two companies each get separate objects.
 */
export function tenantObjectName(ctx: Pick<Tenant, "orgId" | "userId">): string {
  assertOrgId(ctx.orgId);
  if (typeof ctx.userId !== "string" || ctx.userId.trim() === "") {
    throw new Error("tenantObjectName needs a non-empty userId.");
  }
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * Makes the envelope that every queue message, Workflow run, task and event
 * carries. It copies the company and user from the resolved tenant context,
 * never from tool input, and adds a request ID for correlation.
 */
export function tenantEnvelope(ctx: Tenant, requestId: string = crypto.randomUUID()): TenantEnvelope {
  assertOrgId(ctx.orgId);
  if (typeof ctx.userId !== "string" || ctx.userId.trim() === "") {
    throw new Error("tenantEnvelope needs a non-empty userId.");
  }
  if (typeof requestId !== "string" || requestId.trim() === "") {
    throw new Error("tenantEnvelope needs a non-empty requestId.");
  }
  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}
