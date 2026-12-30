import { resolve } from "node:path";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

/**
 * Builds each React widget on its own with Vite and inlines every script and
 * style into one HTML file in widgets-dist/. Building one entry at a time
 * avoids a shared chunk between widgets, so each ui:// resource is truly
 * self-contained: the host can render it with no network requests.
 */
const stepRoot = resolve(import.meta.dirname, "..");
const widgetNames = ["orders-table", "sales-chart", "order-form"];

for (const [index, name] of widgetNames.entries()) {
  await build({
    configFile: false,
    root: resolve(stepRoot, "widgets"),
    publicDir: false,
    plugins: [viteSingleFile()],
    build: {
      outDir: resolve(stepRoot, "widgets-dist"),
      emptyOutDir: index === 0,
      reportCompressedSize: false,
      rollupOptions: {
        input: resolve(stepRoot, "widgets", `${name}.html`),
      },
    },
  });
}
