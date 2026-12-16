import pg from "pg";
import { env } from "cloudflare:workers";

/**
 * The one place this server opens a connection to Neon.
 *
 * Two decisions live here, so every query inherits them:
 *
 * 1. One client per request, closed in `finally`. Workers can serve thousands of
 *    requests on one copy of the code, and a client kept in a module variable
 *    would be shared by people who are not each other's tenants. Step 6 replaces
 *    this with Hyperdrive's pool; until then, correctness first.
 *
 * 2. An `error` listener on every client. A socket that drops mid-query emits
 *    `error`, and an EventEmitter with no listener turns that into an unhandled
 *    rejection that takes down the whole request. With the listener, a dead
 *    connection fails one tool call and is logged.
 */

type PgClient = InstanceType<typeof pg.Client>;

const CONNECTION_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 10_000;

/**
 * Reads DATABASE_URL and pins the strongest SSL behaviour.
 *
 * `sslmode=require` currently behaves as `verify-full` in node-postgres, but it
 * prints a warning and the driver's next major version adopts the weaker libpq
 * meaning. Rewriting it here means a driver upgrade cannot silently stop
 * checking the server's certificate.
 */
function connectionString(): string {
  const url = env.DATABASE_URL;
  if (typeof url !== "string" || url.trim() === "") {
    throw new Error(
      "DATABASE_URL is not set. Locally it comes from .dev.vars (see .dev.vars.example); " +
        "in a deployed Worker it is a secret set with `cf workers secrets update DATABASE_URL`.",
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
    // failure, so it is not logged; a drop in the middle of a query is.
    if (!closing) console.error("database error:", error.message);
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

export type { PgClient };
