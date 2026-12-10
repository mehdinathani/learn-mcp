import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-10",
		entrypoint: "src/index.ts",
		env: {
			NOTES: bindings.kv({
				id: "d47c780db90f455b99d4898f3654e074",
			}),
		},
	},
});
