/**
 * Gives the connector role its password in every tenant database, without the
 * password ever entering git, a migration or a chat.
 *
 * The role itself is created by `0006_tenant_role_and_rls.sql`, which cannot
 * hold a password: migrations are committed, and a password in a committed file
 * is a leaked password. So the password lives in the git-ignored `.dev.vars`
 * (local) and `.env.deploy` (deployed) as `CONNECTOR_DB_PASSWORD`, and this
 * script moves it into Postgres with `alter role`, on the shared database and
 * on each dedicated tenant database.
 *
 * Run it once per database set, after the migrations:
 *
 *   npm run db:connector-password
 *
 * `format(..., %L)` quotes the value, so a password containing a quote cannot
 * break out of the statement.
 */

import pg from "pg";

const { Client } = pg;

type Target = { label: string; url: string | undefined };

function targets(): Target[] {
  return [
    { label: "shared", url: process.env.DATABASE_URL },
    { label: "enterprise", url: process.env.ENTERPRISE_DATABASE_URL },
  ];
}

async function setPassword(label: string, url: string | undefined, password: string): Promise<void> {
  if (!url) {
    const variable = label === "shared" ? "DATABASE_URL" : "ENTERPRISE_DATABASE_URL";
    throw new Error(
      `${variable} is not set. Add it to .dev.vars (or .env.deploy) and run again so the ` +
        `${label} database's connector role gets its password too.`,
    );
  }

  const client = new Client({
    connectionString: url.replace(/sslmode=(require|prefer|verify-ca)\b/g, "sslmode=verify-full"),
  });
  client.on("error", (error) => console.error(`[${label}] database error:`, error.message));

  await client.connect();

  try {
    const quoted = await client.query<{ statement: string }>(
      "select format('alter role stockroom_connector with login password %L', $1::text) as statement",
      [password],
    );
    await client.query(quoted.rows[0].statement);
    console.log(`[${label}] connector role password set. The value was not printed.`);
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const password = process.env.CONNECTOR_DB_PASSWORD;
  if (!password) {
    throw new Error(
      "CONNECTOR_DB_PASSWORD is not set. Add it to .dev.vars (or .env.deploy) and run again.",
    );
  }

  for (const target of targets()) {
    await setPassword(target.label, target.url, password);
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
