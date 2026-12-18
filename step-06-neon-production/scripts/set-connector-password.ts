/**
 * Gives the connector role its password, without the password ever entering
 * git, a migration or a chat.
 *
 * The role itself is created by `0006_tenant_role_and_rls.sql`, which cannot
 * hold a password: migrations are committed, and a password in a committed file
 * is a leaked password. So the password lives in the git-ignored `.dev.vars`
 * (local) and `.env.deploy` (deployed) as `CONNECTOR_DB_PASSWORD`, and this
 * script moves it into Postgres with `alter role`.
 *
 * Run it once per branch, after the migrations:
 *
 *   npm run db:connector-password
 *
 * `format(..., %L)` quotes the value, so a password containing a quote cannot
 * break out of the statement.
 */

import pg from "pg";

const { Client } = pg;

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not set. Run this through `npm run db:connector-password`.");
  }

  const password = process.env.CONNECTOR_DB_PASSWORD;
  if (!password) {
    throw new Error(
      "CONNECTOR_DB_PASSWORD is not set. Add it to .dev.vars (or .env.deploy) and run again.",
    );
  }

  const client = new Client({
    connectionString: url.replace(/sslmode=(require|prefer|verify-ca)\b/g, "sslmode=verify-full"),
  });
  client.on("error", (error) => console.error("database error:", error.message));

  await client.connect();

  try {
    const quoted = await client.query<{ statement: string }>(
      "select format('alter role stockroom_connector with login password %L', $1::text) as statement",
      [password],
    );
    await client.query(quoted.rows[0].statement);
    console.log("Connector role password set. The value was not printed.");
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
