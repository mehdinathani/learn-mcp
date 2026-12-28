import { betterAuth } from "better-auth";
import { Kysely } from "kysely";
import { LibsqlDialect } from "@libsql/kysely-libsql";
import { createAuthOptions } from "../src/auth-options";

/**
 * Schema generation only. This file is never bundled into the Worker.
 *
 * Better Auth's CLI cannot reach Cloudflare D1 (D1 is only reachable from inside
 * a Worker), and its `generate` command supports the Kysely adapter only. So we
 * build the same plugin set as the Worker against a throwaway local SQLite
 * database, let the CLI read its schema, and apply the SQL it writes to D1 with
 * `cf d1 migrations apply`. The plugins come from src/auth-options.ts, so the
 * generated schema always matches the running server.
 *
 * Run it through npm: `npm run auth:schema`.
 */
const db = new Kysely({ dialect: new LibsqlDialect({ url: ":memory:" }) });

export const auth = betterAuth(
  createAuthOptions({
    database: { db, type: "sqlite" },
    baseUrl: "http://localhost:5173",
    secret: "schema-generation-only-not-a-real-secret",
  }),
);
