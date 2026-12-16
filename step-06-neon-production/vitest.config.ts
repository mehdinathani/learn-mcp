import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The plugin runs the tests inside the Workers runtime (workerd). `config: true`
// makes it read cloudflare.config.ts, so the test sees the same Worker and the
// same bindings the deploy will publish.
//
// The timeouts are generous on purpose: these tests open real connections to
// Neon, and a connection from here takes a second or two, not a millisecond.
// A mocked database would run faster and prove less.
export default defineConfig({
  plugins: [cloudflareTest({ config: true })],
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
