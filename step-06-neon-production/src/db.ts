import pg from "pg";
import { env } from "cloudflare:workers";

/**
 * The one place this server opens a connection to Neon.
 *
 * Three decisions live here, so every tool inherits them:
 *
 * 1. Hyperdrive first. In production the Worker reaches the database through a
 *    Hyperdrive binding, which pools connections on Cloudflare's side: a Worker
 *    may serve thousands of requests from one copy of the code, and one new
 *    Postgres connection per request would exhaust Neon's connection limit under
 *    load. `DATABASE_URL` remains the fallback for the scripts and tests that
 *    run outside the Worker.
 *
 * 2. One client per request, closed in `finally`. Pooling is Hyperdrive's job,
 *    not a module-level variable's: a client kept in module scope would be
 *    shared by people who are not each other's tenants.
 *
 * 3. The company is set per transaction, never per session. `forTenant` opens a
 *    transaction, calls `set_config('app.tenant_id', $1, true)` and closes both
 *    together, so a pooled connection cannot carry one company's setting into
 *    the next request (book lesson 19.9).
 */

type PgClient = InstanceType<typeof pg.Client>;

const CONNECTION_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 10_000;

/**
 * The connection string, Hyperdrive's when the binding exists.
 *
 * Hyperdrive gives the Worker a connection string at run time; it is not a
 * secret in the Worker's environment, which is why it is read before
 * `DATABASE_URL`. Locally, `cf dev` supplies the binding's connection string
 * from a git-ignored `.env` file (see `.env.example`), so the password is never
 * written into `cloudflare.config.ts`.
 *
 * `sslmode=require` currently behaves as `verify-full` in node-postgres, but it
 * prints a warning and the driver's next major version adopts the weaker libpq
 * meaning. Rewriting it here means a driver upgrade cannot silently stop
 * checking the server's certificate.
 */
function connectionString(): string {
  const hyperdrive = (env as unknown as { HYPERDRIVE?: { connectionString?: string } }).HYPERDRIVE;
  const url = hyperdrive?.connectionString ?? env.DATABASE_URL;

  if (typeof url !== "string" || url.trim() === "") {
    throw new Error(
      "No database connection string. In a deployed Worker that is the HYPERDRIVE binding; " +
        "locally it comes from `.env` (see `.env.example`) or from DATABASE_URL in `.dev.vars`.",
    );
  }

  return url.trim().replace(/sslmode=(require|prefer|verify-ca)\b/g, "sslmode=verify-full");
}

/** Runs `work` with a connected client, then closes it whatever happened. */
export async function withDatabase<T>(work: (db: PgClient) => Promise<T>): Promise<T> {
  const client = new pg.Client({
    connectionString: connectionString(),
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
 * Runs `work` as one company, inside one transaction.
 *
 * Every tool goes through here, and the company is always the one resolved from
 * the verified token: it is a bound parameter, never text from the model. The
 * database's row-level policies compare `org_id` with this setting, so a query
 * that forgets its own `where org_id = ...` still cannot read another company's
 * rows, and a write for another company is refused by `WITH CHECK`.
 */
export async function forTenant<T>(orgId: string, work: (db: PgClient) => Promise<T>): Promise<T> {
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
  });
}

export type { PgClient };
