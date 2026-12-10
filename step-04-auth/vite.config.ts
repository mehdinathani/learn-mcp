import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// The Cloudflare Vite plugin 2.0 reads cloudflare.config.ts, runs the Worker in
// the Workers runtime during `cf dev`, and builds it for `cf deploy`. There is no
// configPath option: the plugin finds cloudflare.config.ts on its own.
export default defineConfig({
  plugins: [cloudflare()],
});
