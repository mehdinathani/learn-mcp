// The widget build writes self-contained HTML files to widgets-dist/, and the
// Worker imports them as text to serve as ui:// resources.
declare module "*.html?raw" {
  const html: string;
  export default html;
}

// The Skills over MCP resource files are imported as text so Vite bundles them
// into the Worker and the server serves the exact bytes it built digests from.
declare module "*.md?raw" {
  const markdown: string;
  export default markdown;
}
