import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The plugin runs the tests inside the Workers runtime (workerd). `config: true`
// makes it read cloudflare.config.ts, so the test sees the same Worker and the
// same bindings the deploy will publish.
//
// The timeouts are generous on purpose: these tests open real connections to
// Neon, and a connection from here takes a second or two, not a millisecond.
// A mocked database would run faster and prove less.
//
// Files run one at a time: every file opens real connections, and running all
// of them together makes Neon drop some mid-test (TLS closed / connection
// terminated). The tests still share the dev branch's rows, so serial order
// keeps their setup and cleanup predictable too.
export default defineConfig({
  plugins: [cloudflareTest({ config: true })],
  test: {
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
