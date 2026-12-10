import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The plugin runs the tests inside the Workers runtime (workerd). `config: true`
// makes it read cloudflare.config.ts, so the test sees the same Worker and the
// same bindings the deploy will publish.
export default defineConfig({
  plugins: [cloudflareTest({ config: true })],
});
