import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-13",
		entrypoint: "src/index.ts",
		env: {
			// Better Auth's own database. It holds sign-in data only: users,
			// sessions, companies and roles. Business data stays in Neon from step 5.
			AUTH_DB: bindings.d1({
				id: "ac89536c-875b-417f-862c-16e3ece3cefe",
				name: "learn-mcp-step-05-auth",
			}),
			// Set with `cf workers secrets update`, never in this file: the local
			// values live in .dev.vars, which is git-ignored. Declaring them here
			// only tells TypeScript (and cf) that the Worker expects them.
			BETTER_AUTH_URL: bindings.secret(),
			BETTER_AUTH_SECRET: bindings.secret(),
			// Neon Postgres, the business database from this step on. Also set with
			// `cf workers secrets update`, never in this file.
			DATABASE_URL: bindings.secret(),
		},
	},
});
