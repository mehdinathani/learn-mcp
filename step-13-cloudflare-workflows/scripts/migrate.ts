import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

/**
 * Applies `db/migrations/*.sql` to every tenant database, in filename order,
 * once each.
 *
 * Why not D1's own migrations? Sign-in data stays in D1 and keeps using them.
 * Business data lives in Neon, where every branch (`step-13`, `step-13-dev`)
 * and every dedicated enterprise database has to end up identical, and where a
 * plain SQL file is the thing a learner can read and a reviewer can check.
 *
 * One script, every tenant database: a dedicated database that someone forgot
 * to migrate drifts silently, and its tools break in ways the shared database
 * never shows. Targets come from the owner connection strings in `.dev.vars`:
 * `DATABASE_URL` for the shared database and `ENTERPRISE_DATABASE_URL` for the
 * dedicated tier. Tools never read this list; they go through the tenant router.
 *
 * Two rules make it safe to rerun:
 * - each file runs inside a transaction together with its own row in
 *   `schema_migrations`, so a failure leaves neither the change nor the record;
 * - the checksum catches an edited file. A migration is history: once applied,
 *   a change belongs in a new numbered file, never in the old one.
 *
 * Run it with `npm run db:migrate`, which passes `.dev.vars` for the URLs.
 */

const { Client } = pg;

const MIGRATIONS_DIR = join(process.cwd(), "db", "migrations");

type Target = { label: string; url: string | undefined };

function checksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

function targets(): Target[] {
  return [
    { label: "shared", url: process.env.DATABASE_URL },
    { label: "enterprise", url: process.env.ENTERPRISE_DATABASE_URL },
  ];
}

async function migrate(target: Target): Promise<number> {
  const { label, url } = target;

  if (!url) {
    const variable = label === "shared" ? "DATABASE_URL" : "ENTERPRISE_DATABASE_URL";
    throw new Error(
      `${variable} is not set. Migrations must reach every tenant database: add the ` +
        `${label} database's owner connection string to .dev.vars, then run ` +
        "`npm run db:migrate` again.",
    );
  }

  const files = migrationFiles();
  if (files.length === 0) {
    throw new Error(`No .sql files found in ${MIGRATIONS_DIR}.`);
  }

  const client = new Client({
    connectionString: url.replace(/sslmode=(require|prefer|verify-ca)\b/g, "sslmode=verify-full"),
  });
  // A dropped connection must be reported, not thrown as an unhandled rejection.
  client.on("error", (error) => console.error(`[${label}] database error:`, error.message));

  await client.connect();

  try {
    await client.query(`
      create table if not exists schema_migrations (
        version text primary key,
        checksum text not null,
        applied_at timestamptz not null default now()
      )
    `);

    const applied = new Map<string, string>(
      (await client.query<{ version: string; checksum: string }>(
        "select version, checksum from schema_migrations",
      )).rows.map((row) => [row.version, row.checksum]),
    );

    let ran = 0;

    for (const file of files) {
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      const current = checksum(sql);
      const previous = applied.get(file);

      if (previous !== undefined) {
        if (previous !== current) {
          throw new Error(
            `${file} has already run but its contents changed. ` +
              "Migrations are history: put the change in a new numbered file instead.",
          );
        }
        console.log(`[${label}] skip  ${file}`);
        continue;
      }

      // One transaction per file: the schema change and its record land together.
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (version, checksum) values ($1, $2)", [
          file,
          current,
        ]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw new Error(`${file} failed on ${label} and was rolled back: ${(error as Error).message}`);
      }

      console.log(`[${label}] apply ${file}`);
      ran += 1;
    }

    console.log(
      `[${label}] ${ran === 0 ? "Nothing to do: the database is up to date." : `Applied ${ran} migration(s).`}`,
    );
    return ran;
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  for (const target of targets()) {
    await migrate(target);
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
