import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bindings, defineConfig } from "cf/config";

/**
 * The local connection string for a Hyperdrive binding, kept in a git-ignored
 * file (`.env.hyperdrive`, `.env.hyperdrive.enterprise`, matched by the root
 * `.gitignore`'s `.env.*`) rather than in this file, because it holds a
 * password. Each file points at the connector role so local runs and tests
 * obey row-level security just like production. In a deployed Worker the
 * binding's connection string comes from Hyperdrive itself and these files are
 * not present.
 */
function localHyperdriveConnection(fileName: string): string | undefined {
  const file = resolve(process.cwd(), fileName);
  if (!existsSync(file)) return undefined;
  const value = readFileSync(file, "utf8").trim();
  return value === "" ? undefined : value;
}

const localHyperdrive = localHyperdriveConnection(".env.hyperdrive");
const localEnterpriseHyperdrive = localHyperdriveConnection(".env.hyperdrive.enterprise");

export default defineConfig({
	worker: {
		name: "learn-mcp-step-07",
		// Today in UTC is 2026-12-19, but the installed workerd binary
		// (1.20261208.1) refuses any date newer than 2026-12-15, and the tests
		// run inside it. Move this forward once the toolchain ships a newer
		// runtime.
		compatibilityDate: "2026-12-15",
		entrypoint: "src/index.ts",
		env: {
			// Better Auth's own database. It holds sign-in data only: users,
			// sessions, companies and roles. Business data stays in Neon from step 5.
			AUTH_DB: bindings.d1({
				id: "c6262580-27f6-4a82-8711-5cfbcc1fa47a",
				name: "learn-mcp-step-07-auth",
			}),
			// Per-company settings cache. Every key starts with `org:<orgId>:` via
			// `tenantKey(ctx, "settings")`, and an update clears the key.
			SETTINGS_KV: bindings.kv({
				id: "f56119a5f78646b5acef348df8f64db0",
			}),
			// Set with `cf workers secrets update`, never in this file: the local
			// values live in .dev.vars, which is git-ignored. Declaring them here
			// only tells TypeScript (and cf) that the Worker expects them.
			BETTER_AUTH_URL: bindings.secret(),
			BETTER_AUTH_SECRET: bindings.secret(),
			// Neon Postgres, the business database from this step on. Also set with
			// `cf workers secrets update`, never in this file.
			DATABASE_URL: bindings.secret(),
			// Pooled connection to the shared Neon database as the least-privilege
			// connector role. Local runs and tests use the `.env.hyperdrive`
			// connection string; in the deployed Worker the binding uses the
			// Hyperdrive config's origin.
			HYPERDRIVE: bindings.hyperdrive({
				id: "813281beadb541749dbc9f5bebc7257a",
				...(localHyperdrive ? { dev: { connectionString: localHyperdrive } } : {}),
			}),
			// Pooled connection to the dedicated enterprise Neon database, with its
			// own Hyperdrive config and query caching off. The tenant router picks
			// this binding only for companies whose `tenants` row names it.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "fc88b98c394840f3835ae66f5bba1460",
				...(localEnterpriseHyperdrive
					? { dev: { connectionString: localEnterpriseHyperdrive } }
					: {}),
			}),
		},
	},
});
