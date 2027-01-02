import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bindings, defineConfig, exports, triggers } from "cf/config";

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
		name: "learn-mcp-step-13",
		// The installed workerd binary (1.20261208.1) refuses any date newer than
		// 2026-12-15, and the tests run inside it. Move this forward once the
		// toolchain ships a newer runtime.
		compatibilityDate: "2026-12-15",
		entrypoint: "src/index.ts",
		// Durable Object classes must be declared here as well as bound below.
		// The `exports` entry registers the class and its SQLite storage backend;
		// the `USER_STATE` binding gives the Worker a stub to reach it.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			// The durable sales-report job from step 13. The Workflow classes are
			// exported from src/index.ts, like the Durable Object above.
			GenerateSalesReport: exports.workflow({ name: "generate_sales_report" }),
		},
		// Queue consumers run the same Worker's `queue()` handler in the
		// background. The main queue retries transient failures three times,
		// 30 seconds apart, then sends the message to its dead-letter queue; the
		// DLQ has its own consumer so failed rows are marked and imports finish.
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-13-order-imports",
				maxBatchSize: 5,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 30,
				deadLetterQueue: "learn-mcp-step-13-order-imports-dlq",
			}),
			triggers.queue({
				name: "learn-mcp-step-13-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 30,
			}),
		],
		env: {
			// Producer binding: `bulk_import_orders` sends one message per batch
			// of up to 50 rows here, then returns the import ID straight away.
			IMPORT_QUEUE: bindings.queue({ name: "learn-mcp-step-13-order-imports" }),
			// The report Workflow: `start_sales_report` creates an instance here,
			// and `approve_report` sends that instance its approval event.
			REPORT_WORKFLOW: bindings.workflow({
				name: "generate_sales_report",
				worker: "learn-mcp-step-13",
				exportName: "GenerateSalesReport",
			}),
			// One UserState object per signed-in user, addressed by
			// `org:<orgId>:user:<userId>`. The binding refers to this same Worker's
			// exported class, named above.
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-13",
				exportName: "UserState",
			}),
			// Better Auth's own database. It holds sign-in data only: users,
			// sessions, companies and roles. Business data stays in Neon from step 5.
			AUTH_DB: bindings.d1({
				id: "289543f1-2d91-4d5f-ab95-9ef0f2adcf25",
				name: "learn-mcp-step-13-auth",
			}),
			// Per-company settings cache. Every key starts with `org:<orgId>:` via
			// `tenantKey(ctx, "settings")`, and an update clears the key.
			SETTINGS_KV: bindings.kv({
				id: "e10265aad0d240bd96e8ae2b9225485e",
			}),
			// Workers AI: the embedding model (`@cf/baai/bge-m3`) is called through
			// this binding from the deployed Worker.
			AI: bindings.ai(),
			// Non-secret switch read by `embed()`: "test" selects the deterministic
			// embedder with no network calls. Tests set it to "test" in
			// vitest.config.ts; deploys use the default, Workers AI.
			EMBEDDINGS_PROVIDER: bindings.text(process.env.EMBEDDINGS_PROVIDER ?? "workers-ai"),
			// Set with `cf workers secrets update`, never in this file: the local
			// values live in .dev.vars, which is git-ignored. Declaring them here
			// only tells TypeScript (and cf) that the Worker expects them.
			BETTER_AUTH_URL: bindings.secret(),
			BETTER_AUTH_SECRET: bindings.secret(),
			// Test-only binding: withOwner() in test/tenant-isolation.test.ts opens
			// an owner connection to compare against the connector role. It is
			// declared only when vitest.config.ts sets LOCAL_TESTS, so a deployed
			// Worker is never asked for an owner connection string.
			...(process.env.LOCAL_TESTS === "1" ? { DATABASE_URL: bindings.secret() } : {}),
			// Pooled connection to the shared Neon database as the least-privilege
			// connector role. Local runs and tests use the `.env.hyperdrive`
			// connection string; in the deployed Worker the binding uses the
			// Hyperdrive config's origin.
			HYPERDRIVE: bindings.hyperdrive({
				id: "0bdb23f167f7468ca207fab859d7a507",
				...(localHyperdrive ? { dev: { connectionString: localHyperdrive } } : {}),
			}),
			// Pooled connection to the dedicated enterprise Neon database, with its
			// own Hyperdrive config and query caching off. The tenant router picks
			// this binding only for companies whose `tenants` row names it.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "0d5b786ff10745058bb1b760451f04d9",
				...(localEnterpriseHyperdrive
					? { dev: { connectionString: localEnterpriseHyperdrive } }
					: {}),
			}),
		},
	},
});
