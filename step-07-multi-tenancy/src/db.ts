import pg from "pg";
import { env } from "cloudflare:workers";
import type { Tenant } from "./tenant";

/**
 * The one place this server opens a connection to Neon, and the tenant router
 * every tool goes through.
 *
 * Four decisions live here, so every tool inherits them:
 *
 * 1. Hyperdrive first. In production the Worker reaches each database through
 *    its own Hyperdrive binding, which pools connections on Cloudflare's side
 *    (one Worker copy serves thousands of requests, and a new connection per
 *    request would exhaust Neon's limit). `DATABASE_URL` remains the fallback
 *    for the shared database only, for scripts and tests outside the Worker.
 *
 * 2. One client per request, closed in `finally`. Pooling is Hyperdrive's job,
 *    not a module-level variable's: a client kept in module scope would be
 *    shared by people who are not each other's tenants.
 *
 * 3. The company is set per transaction, never per session. `forTenant` opens a
 *    transaction, calls `set_config('app.tenant_id', $1, true)` and closes both
 *    together, so a pooled connection cannot carry one company's setting into
 *    the next request (book lesson 19.9).
 *
 * 4. `forTenant` is the tenant router. It reads the binding name from the
 *    resolved tenant context and never from tool code or tool input, so tools
 *    do not know whether a company is on the shared database or its own
 *    dedicated Neon database.
 */

type PgClient = InstanceType<typeof pg.Client>;

type HyperdriveBinding = { connectionString?: string };

const SHARED_BINDING = "HYPERDRIVE";
const CONNECTION_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 10_000;

/**
 * The connection string for one binding, Hyperdrive's when it exists.
 *
 * Hyperdrive gives the Worker a connection string at run time; it is not a
 * secret in the Worker's environment, so a dedicated database's password never
 * appears in `cloudflare.config.ts` or `.dev.vars` for the Worker. Locally,
 * `cf dev` supplies the binding's connection string from a git-ignored
 * `.env.hyperdrive*` file. `DATABASE_URL` is only a fallback for the shared
 * binding, for scripts and tests that run outside the Worker.
 *
 * `sslmode=require` currently behaves as `verify-full` in node-postgres, but it
 * prints a warning and the driver's next major version adopts the weaker libpq
 * meaning. Rewriting it here means a driver upgrade cannot silently stop
 * checking the server's certificate.
 */
function connectionString(binding: string): string {
  const hyperdrive = (env as unknown as Record<string, HyperdriveBinding | undefined>)[binding];
  const fallback = binding === SHARED_BINDING ? env.DATABASE_URL : undefined;
  const url = hyperdrive?.connectionString ?? fallback;

  if (typeof url !== "string" || url.trim() === "") {
    throw new Error(
      `No database connection string for the "${binding}" binding. In a deployed Worker it ` +
        "comes from that Hyperdrive config; locally from its `.env.hyperdrive*` file or, " +
        "for the shared database only, DATABASE_URL in `.dev.vars`.",
    );
  }

  return url.trim().replace(/sslmode=(require|prefer|verify-ca)\b/g, "sslmode=verify-full");
}

/** Runs `work` with a connected client, then closes it whatever happened. */
export async function withDatabase<T>(
  work: (db: PgClient) => Promise<T>,
  binding: string = SHARED_BINDING,
): Promise<T> {
  const client = new pg.Client({
    connectionString: connectionString(binding),
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    query_timeout: STATEMENT_TIMEOUT_MS,
  });

  let closing = false;

  client.on("error", (error) => {
    // Closing the socket makes pg-cloudflare emit one last error. That is not a
    // failure, so it is not logged; a drop in the middle of a query is. Log the
    // code, never the message, so a row's values cannot reach the log.
    if (!closing) {
      const code = (error as { code?: unknown }).code;
      console.error("database connection error:", typeof code === "string" ? code : error.name);
    }
  });

  await client.connect();
  try {
    return await work(client);
  } finally {
    closing = true;
    // `end()` can itself fail on a socket that is already gone, and that must
    // not hide the error that got us here.
    await client.end().catch(() => {});
  }
}

/**
 * The tenant router: runs `work` as one company, inside one transaction on the
 * database that company's tenant context names.
 *
 * Every tool passes the tenant resolved from the verified token. The binding
 * name comes from that context, never from the model, and the org id is a
 * bound parameter, never text from the model. In both tiers the database's
 * row-level policies compare `org_id` with this setting, so a query that
 * forgets its own `where org_id = ...` still cannot read another company's
 * rows, and a write for another company is refused by `WITH CHECK`.
 *
 * A string is accepted for scripts and tests that run against the shared
 * database only; it means the shared default.
 */
export async function forTenant<T>(
  tenant: Pick<Tenant, "orgId" | "databaseBinding"> | string,
  work: (db: PgClient) => Promise<T>,
): Promise<T> {
  const orgId = typeof tenant === "string" ? tenant : tenant.orgId;
  const binding = typeof tenant === "string" ? SHARED_BINDING : tenant.databaseBinding;

  return withDatabase(async (db) => {
    await db.query("begin");
    try {
      await db.query("select set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(db);
      await db.query("commit");
      return result;
    } catch (error) {
      // A failed rollback must not hide the error that caused it.
      await db.query("rollback").catch(() => {});
      throw error;
    }
  }, binding);
}

export type { PgClient };
