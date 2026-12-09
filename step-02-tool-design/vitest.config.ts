import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The plugin runs the tests inside the Workers runtime (workerd) and reads our
// wrangler.jsonc, so the test sees the same Worker the deploy will publish.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
});
