# Step 09 notes: Generative UI with MCP Apps

Live server: LIVE - https://learn-mcp-step-09.mehdi-stockroom.workers.dev/mcp
Route: FDE Hackathon
Hours: in class 0 · at home 6 · total 6

## What I built and how to run it

Step 08's multi-tenant server now serves three portable React MCP Apps
widgets with the standard `@modelcontextprotocol/ext-apps` APIs. Each widget
is built with Vite and `vite-plugin-singlefile` into one self-contained HTML
file in `widgets-dist/` (git-ignored and rebuilt by the scripts), then served
from the Worker as a `ui://` resource with MIME type
`text/html;profile=mcp-app`:

- **Orders table** (`ui://stockroom/orders-table.html`) is linked to
  `list_orders` and shows the company's paginated orders and totals.
- **Sales chart** (`ui://stockroom/sales-chart.html`) is linked to
  `get_sales_summary` and charts revenue grouped by month, product or customer.
- **Order form** (`ui://stockroom/order-form.html`) is opened by the new
  read-only `open_order_form` tool. It offers only the signed-in company's
  customers and products, and submits through
  `app.callServerTool({ name: "create_order", ... })`; the server still
  validates the order and re-checks the caller's company.

Tools still return a text `content` summary alongside `structuredContent`, so
clients that cannot render a widget still get the answer. Widgets use only
standard MCP Apps APIs (no `window.openai` or client-specific calls). Step 09
has its own Worker, KV namespace, D1 auth database, Neon project branches
(`step-09` and `step-09-enterprise`), Hyperdrive configs and auth secret, so
Step 08 stays live.

### How to run and test

```powershell
cd step-09-generative-ui-mcp-apps
npm install
npm run typecheck      # build widgets, cf workers types, root and widget tsc
npm test               # build widgets, then Vitest in the Workers runtime
npm run build:widgets  # outputs orders-table, sales-chart and order-form HTML
npm run deploy         # build widgets, then cf deploy
```

## Resource and deployment notes

- New Step 09 resources: Worker `learn-mcp-step-09`, KV
  `learn-mcp-step-09-settings`, D1 auth database
  `learn-mcp-step-09-auth` (auth migrations applied locally and remotely), and
  a new Neon project with branches `step-09` and `step-09-enterprise`. Both
  branches were migrated and seeded, real `@cf/baai/bge-m3` embeddings were
  loaded for both companies, and both Hyperdrive configs are bound to the
  Step 09 Worker. Step 08's resources and branches were left untouched.
- Step 09's D1 auth database has the login accounts and both companies used
  for testing: shared company
  `8402448f-ef93-4241-b140-4756a4bbe874` (`mehdinathani1` admin,
  `mehdinathani2` member) and enterprise company
  `af9ad478-0b06-4016-8264-cdab099d4782` (`mehdinathani2` admin). Only users,
  accounts, organizations, members and tenant tiers were copied; sessions,
  JWKS and OAuth tokens were not copied. Step 09 generated its own signing
  key from its own `BETTER_AUTH_SECRET`.
- The Worker holds only the `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` Worker
  secrets (`https://learn-mcp-step-09.mehdi-stockroom.workers.dev`); it reaches
  Neon only through its `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE` bindings. No
  secret values or local environment files are tracked.
- Live checks against the deployed Worker:
  - `POST /mcp` without a token returns HTTP 401 with
    `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-09.mehdi-stockroom.workers.dev/.well-known/oauth-protected-resource/mcp"`;
    the protected-resource metadata endpoint returns 200 naming the Step 09
    auth server, and both `/api/auth/.well-known/openid-configuration` and
    `/api/auth/jwks` return 200 with the fresh signing key.
  - The built widget HTML files have no external `<script src>` or
    `<link href>` dependencies and no `window.openai` calls.
- `npm run typecheck` passes. The final clean `npm test` run passed all
  **9 test files and 67 tests** (including the three widget resources,
  self-contained HTML checks, `open_order_form` tenant scoping, and the
  existing cross-tenant suites).
- Tested in Claude and ChatGPT: the order form rendered, created an order
  through `create_order`, and showed the created order number and total in
  both clients. Screenshots are saved as `claude.png` and `chatgpt.png`.

## Tenant isolation

- The company and user always come from the verified access token resolved by
  the tenant module; no tool or widget accepts a company or user ID as input.
- Widgets are fixed HTML resources with no embedded data. All rows and form
  options come from tool results already scoped to the signed-in company, and
  the order form's `create_order` callback is a normal server tool call that
  re-checks membership, role and tenant before writing.
- `getOrderFormOptions` reads only the current tenant's customers and products,
  and `open_order_form` never creates an order. `test/server.test.ts` checks
  that the options contain only the company's own rows and that opening the
  form writes nothing; the full cross-tenant and RLS tests also pass.
- Built widget responses are returned as private per-caller tool output; the
  shared resource HTML contains no tenant data.

## Progress against Step 09 requirements

- [ ] Your fork is synced with the bootcamp repo
- [ ] All code for this step is in `step-09-generative-ui-mcp-apps/` and pushed to your fork
- [x] No secrets are committed (`.dev.vars.example` only): all private files
      (`node_modules/`, `.dev.vars`, `.env.*` except examples, `.cloudflare/`,
      `widgets-dist/`, `.env.hyperdrive*`) are git-ignored; examples contain
      placeholders only.
- [x] The server is deployed to your own Cloudflare account and the `/mcp`
      URL works.
- [x] Tenant isolation: widgets show only the signed-in company's data, and
      every tool a widget calls re-checks the caller's company.
- [x] It works in claude.ai or Claude Desktop.
- [x] It works in ChatGPT (custom MCP server).
- [x] Screenshots are committed in this step's folder as `claude.png` and
      `chatgpt.png`, showing the order-form React widget creating an order in
      each client (cropped to remove anything private).
- [x] NOTES.md starts with this step's live `/mcp` URL.
- [x] Reflection: the three lines under `## Reflection` are written in the
      learner's own words.
- [ ] Tagged `step-09-done` and pushed in GitHub Desktop.
- [ ] Submitted once through the bootcamp form, or updated the response, with
      the fork URL, last step completed (Step 09) and live server URL.

## My decisions

Implementation choices currently in the repo (review these and rewrite in your
own words if anything changes before the next defence):

- Match the widget to the intent: raw order rows use the orders table,
  grouped totals use the sales chart, and entering a new order uses the form.
- Build each widget as its own React entry with Vite's single-file plugin, so
  each `ui://` resource is one self-contained HTML document with no extra
  network requests.
- Keep every tool's text content and `structuredContent` so non-widget clients
  get the same answer; the widget is an addition, not a replacement.
- Make the form call the existing `create_order` tool rather than adding a new
  write path, so validation, role checks and tenant isolation stay in one
  place on the server.
- Add a read-only `open_order_form` tool that returns only the signed-in
  company's form options; opening the form never writes an order.
- Start a new Neon project for Step 09 because the free plan's branch limit
  was reached with the old project, keeping Step 08's branches untouched.

## Practice

Practice: skipped (hackathon route; practice questions are not graded)

## Reflection

- What I learned: This was my first time using a widget in chat; it showed me we can do a lot more than text, like charts, forms and CEO reporting.
- What was hard, and how I got past it: I hit the Neon branch limit with the old project, so I switched back to a new Neon project for Step 09.
- What I will learn next on my own: How to secure widget forms, especially validating the data a form submits.
