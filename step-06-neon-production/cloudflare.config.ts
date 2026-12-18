import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bindings, defineConfig } from "cf/config";

/**
 * The local connection string for the Hyperdrive binding, kept in a
 * git-ignored file (`.env.hyperdrive`, matched by the root `.gitignore`'s
 * `.env.*`) rather than in this file, because it holds a password. It points at
 * the connector role so local runs and tests obey row-level security just like
 * production. In a deployed Worker the binding's connection string comes from
 * Hyperdrive itself and this file is not present.
 */
function localHyperdriveConnection(): string | undefined {
  const file = resolve(process.cwd(), ".env.hyperdrive");
  if (!existsSync(file)) return undefined;
  const value = readFileSync(file, "utf8").trim();
  return value === "" ? undefined : value;
}

const localHyperdrive = localHyperdriveConnection();

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		// Today in UTC is 2026-12-16, but the installed workerd binary
		// (1.20261208.1) refuses any date newer than 2026-12-15, and the tests
		// run inside it. Move this forward once the toolchain ships a newer
		// runtime.
		compatibilityDate: "2026-12-15",
		entrypoint: "src/index.ts",
		env: {
			// Better Auth's own database. It holds sign-in data only: users,
			// sessions, companies and roles. Business data stays in Neon from step 5.
			AUTH_DB: bindings.d1({
				id: "8b4b18a1-9c3a-4246-a5cc-11fd8af4115b",
				name: "learn-mcp-step-06-auth",
			}),
			// Set with `cf workers secrets update`, never in this file: the local
			// values live in .dev.vars, which is git-ignored. Declaring them here
			// only tells TypeScript (and cf) that the Worker expects them.
			BETTER_AUTH_URL: bindings.secret(),
			BETTER_AUTH_SECRET: bindings.secret(),
			// Neon Postgres, the business database from this step on. Also set with
			// `cf workers secrets update`, never in this file.
			DATABASE_URL: bindings.secret(),
			// Pooled connection to Neon as the least-privilege connector role.
			// Local runs and tests use the `dev.connectionString` above; in the
			// deployed Worker the binding uses the Hyperdrive config's origin.
			HYPERDRIVE: bindings.hyperdrive({
				id: "89b9780ca1d04f738a27171f30b21b2e",
				...(localHyperdrive ? { dev: { connectionString: localHyperdrive } } : {}),
			}),
		},
	},
});
