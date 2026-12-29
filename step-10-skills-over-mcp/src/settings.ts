import { env } from "cloudflare:workers";
import { forTenant, type PgClient } from "./db";
import { tenantKey, type Tenant } from "./tenant";

/**
 * Company settings: read from Neon, cached in Workers KV under the company's
 * own key, and cleared on update.
 *
 * The cache key comes only from `tenantKey(ctx, "settings")`, so two companies
 * can never share an entry even though both call the same tool. The database
 * row is still the source of truth, guarded by row-level security; KV only
 * saves a round trip.
 */

export type CompanySettings = {
  /** ISO 4217 three-letter code, uppercase, e.g. USD. */
  currency: string;
  /** Month the fiscal year starts, 1 (January) to 12 (December). */
  fiscalYearStart: number;
  /** Sales total at or above which a sale needs attention. */
  salesThreshold: number;
};

export const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStart: 1,
  salesThreshold: 0,
};

const CACHE_TTL_SECONDS = 300;

export type SettingsSource = "kv" | "database";

type SettingsRow = {
  currency: string;
  fiscal_year_start: number;
  sales_threshold: string;
};

function fromRow(row: SettingsRow): CompanySettings {
  return {
    currency: row.currency,
    fiscalYearStart: Number(row.fiscal_year_start),
    salesThreshold: Number(row.sales_threshold),
  };
}

function isSettings(value: unknown): value is CompanySettings {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.currency === "string" &&
    /^[A-Z]{3}$/.test(candidate.currency) &&
    typeof candidate.fiscalYearStart === "number" &&
    Number.isInteger(candidate.fiscalYearStart) &&
    candidate.fiscalYearStart >= 1 &&
    candidate.fiscalYearStart <= 12 &&
    typeof candidate.salesThreshold === "number" &&
    Number.isFinite(candidate.salesThreshold) &&
    candidate.salesThreshold >= 0
  );
}

async function readFromDatabase(tenant: Tenant, db: PgClient): Promise<CompanySettings> {
  const result = await db.query<SettingsRow>(
    `select currency, fiscal_year_start, sales_threshold
       from company_settings
      where org_id = $1`,
    [tenant.orgId],
  );
  const row = result.rows[0];
  return row ? fromRow(row) : { ...DEFAULT_SETTINGS };
}

/** Returns this company's settings, using the KV cache when it has a valid copy. */
export async function getSettings(
  tenant: Tenant,
): Promise<{ settings: CompanySettings; source: SettingsSource }> {
  const key = tenantKey(tenant, "settings");

  const cached = await env.SETTINGS_KV.get<CompanySettings>(key, "json");
  if (isSettings(cached)) {
    return { settings: cached, source: "kv" };
  }

  const settings = await forTenant(tenant, (db) => readFromDatabase(tenant, db));
  await env.SETTINGS_KV.put(key, JSON.stringify(settings), {
    expirationTtl: CACHE_TTL_SECONDS,
  });
  return { settings, source: "database" };
}

export type SettingsChanges = Partial<CompanySettings>;

/**
 * Merges changes into the company's settings row and clears the KV cache. Runs
 * in one tenant transaction, so the read-modify-write is scoped to this
 * company and rolls back as a unit if the write fails.
 */
export async function updateSettings(
  tenant: Tenant,
  changes: SettingsChanges,
): Promise<CompanySettings> {
  const updated = await forTenant(tenant, async (db) => {
    const current = await readFromDatabase(tenant, db);
    const next: CompanySettings = {
      currency: changes.currency ?? current.currency,
      fiscalYearStart: changes.fiscalYearStart ?? current.fiscalYearStart,
      salesThreshold: changes.salesThreshold ?? current.salesThreshold,
    };

    await db.query(
      `insert into company_settings
         (org_id, currency, fiscal_year_start, sales_threshold, updated_at, updated_by)
       values ($1, $2, $3, $4, now(), $5)
       on conflict (org_id) do update
         set currency = excluded.currency,
             fiscal_year_start = excluded.fiscal_year_start,
             sales_threshold = excluded.sales_threshold,
             updated_at = excluded.updated_at,
             updated_by = excluded.updated_by`,
      [tenant.orgId, next.currency, next.fiscalYearStart, next.salesThreshold, tenant.userId],
    );

    return next;
  });

  await env.SETTINGS_KV.delete(tenantKey(tenant, "settings"));
  return updated;
}
