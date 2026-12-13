import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-10",
		entrypoint: "src/index.ts",
		env: {
			// This step's own namespace, so step 04 never reads or writes step 03's
			// notes. Cloudflare may answer the next call from a different copy of
			// this Worker, so notes live in KV, never in memory.
			NOTES: bindings.kv({
				id: "78e52a56e6bf4e34a6bc0ba0b32e4031",
			}),
			// Better Auth's own database. It holds sign-in data only: users,
			// sessions, companies and roles. Business data stays in Neon from step 5.
			AUTH_DB: bindings.d1({
				id: "97da1ed1-c013-4c19-9347-fcebb983b531",
				name: "learn-mcp-step-04-auth",
			}),
			// Set with `cf workers secrets update`, never in this file: the local
			// values live in .dev.vars, which is git-ignored. Declaring them here
			// only tells TypeScript (and cf) that the Worker expects them.
			BETTER_AUTH_URL: bindings.secret(),
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
});
