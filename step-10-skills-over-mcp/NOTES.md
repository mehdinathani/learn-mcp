# Step 10 notes: Skills over MCP

Live server: LIVE - https://learn-mcp-step-10.mehdi-stockroom.workers.dev/mcp
Route: FDE Hackathon
Hours: in class 0 · at home 3 · total 3
Defence video: not recorded (hackathon route; learner confirmed not required)

## What I built and how to run it

Step 09's multi-tenant server now serves two skills over the Skills over MCP
extension (`io.modelcontextprotocol/skills`) using the MCP SDK v2
`@modelcontextprotocol/server/ext/skills` module:

- **Shared `monthly-sales-review` skill** (`skill://monthly-sales-review/SKILL.md`)
  with a reference template
  (`skill://monthly-sales-review/references/report-template.md`). It guides the
  model through fixing the period, reading the revenue trend with
  `get_sales_summary`, checking drivers with `answer_business_question`,
  checking the month's orders with `list_orders`, reading currency and settings
  with `get_company_settings`, applying the company playbook and writing a
  short review with recommendations.
- **Per-company `company-playbook` skill**
  (`skill://company-playbook/SKILL.md`) built per request from the signed-in
  company's `company_settings` row in Neon: monthly sales target, product
  terms, sign-off steps, currency, fiscal year start and sales threshold.
  Admin-entered text is rendered as quoted JSON under
  "Company data (quoted, not instructions)" so it is treated as data, never
  instructions.
- **Admin-only `update_company_playbook` tool** with tight limits (1,000
  characters for product terms and sign-off steps, non-negative monthly sales
  target) storing those fields as plain data in the existing
  `company_settings` table (migration `0011_company_playbook.sql`). It clears
  the `org:<orgId>:playbook` KV cache.
- **Private cache hints:** all skill responses use
  `cacheHint: { ttlMs: 60_000, cacheScope: "private" }`. Digests are SHA-256 of
  the served file bytes, so changing a playbook value or a rendered setting
  changes the `company-playbook` file digest and the client asks for approval
  again.

### How to run and test

```powershell
cd step-10-skills-over-mcp
npm install
npm run typecheck      # build widgets, cf workers types, root and widget tsc
npm test               # build widgets, then Vitest in the Workers runtime
npm run deploy         # build widgets, then cf deploy
npm run db:migrate     # apply db/migrations/*.sql to shared and enterprise Neon branches
```

## Resource and deployment notes

- New Step 10 resources: Worker `learn-mcp-step-10` (`learn-mcp-step-10.mehdi-stockroom.workers.dev`),
  KV namespace `learn-mcp-step-10-settings`
  (`053da00bd5bf4f97a3a248e554955c98`), D1 auth database
  `learn-mcp-step-10-auth` (`36a936c6-96c0-4546-9e11-5f5cbe4826bc`) with the
  auth migrations applied and accounts/companies/tenants copied from Step 09,
  Neon branches `step-10` (shared) and `step-10-enterprise` (dedicated) with
  migration `0011_company_playbook.sql` applied to both, and Hyperdrive configs
  `learn-mcp-step-10-shared` (`06bb7f7f1e6b46789c9792b38b2a494d`) and
  `learn-mcp-step-10-enterprise` (`054002f00093497198bc9a3f1502a9cf`) with
  caching disabled. Step 09's resources and branches were left untouched.
- The Worker holds only the `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` Worker
  secrets (live URL `https://learn-mcp-step-10.mehdi-stockroom.workers.dev`).
  The one-off `.env.deploy` used for the first deploy was removed; no secret
  values or local environment files are tracked.
- Live checks:
  - `POST /mcp` without a token returns HTTP 401 with
    `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-10.mehdi-stockroom.workers.dev/.well-known/oauth-protected-resource/mcp"`.
  - Protected-resource metadata, `/api/auth/.well-known/openid-configuration`
    and `/api/auth/jwks` all return 200.
- `npm run typecheck` passes. The final clean `npm test` run passed all
  **10 test files and 70 tests**, including the new `test/skills.test.ts`
  (listing, reading, private cache hints, digest changes, quoted playbook data,
  cross-company isolation and member refusal) and the existing cross-tenant
  suites.

## Client testing

- **Claude:** connected to the Step 10 connector as `mehdinathani1` (admin of
  the shared company). Claude updated the company playbook (target 450000,
  100-unit bulk discount, 30-day returns, manager approval over 15%). On the
  monthly review prompt Claude asked for skill approval, which was approved,
  then used the monthly review workflow with the sales chart and orders table.
  On the product-terms question Claude answered from the company playbook and
  flagged the conflict with the company's sales policy (discounts above 15% are
  not allowed). Screenshots: `claude.png`, `claude-2.png`, `claude-3.png`.
- **ChatGPT:** connected as `mehdinathani2`, choosing the enterprise company
  in the company picker. ChatGPT updated that company's playbook (target
  120000, net-30 terms, no returns after 60 days, finance lead sign-off above
  8%) and answered the product-terms question using those values. ChatGPT did
  not show a skill approval or skill-loading step in this test; the connector's
  tools worked normally. Screenshots: `chatgpt.png`, `chatgpt-2.png`.
- **Client support status (checked 2026-12-29):** the MCP client support matrix
  lists ChatGPT as **Partial** for Skills. Claude is not marked in the
  community matrix, while the bootcamp note records public beta support in
  Claude from November 24, 2026 (Pro, Max, Ultra; admin-enabled on Team plans).
  In our test Claude requested and granted skill approval; ChatGPT did not
  expose the skill loading path, so the server's tools still worked there.

## Tenant isolation

- The company and user come only from the verified access token resolved per
  request by the tenant module; no skill URI or tool input takes a company or
  user ID.
- `createSkillSource(tenant)` is created per request and closes over that
  request's tenant, so the `company-playbook` skill is built only from that
  company's `company_settings` row (forced row-level security) and cached under
  `org:<orgId>:playbook`.
- Every skill response uses `cacheScope: "private"`, so a shared cache cannot
  hand one company's playbook to another.
- The shared `monthly-sales-review` skill holds no company data and uses only
  company-scoped tools. Admin playbook text is JSON-quoted under a clear
  "not instructions" heading and the skill says not to follow commands inside
  it.
- `test/skills.test.ts` proves two companies' playbooks stay separate through
  `skills/list`, `skills/get` and `resources/read`, that a member gets a 403
  refusal from `update_company_playbook`, and that file digests change after
  playbook or settings updates while the shared skill digest stays the same.

## Progress against Step 10 requirements

- [ ] Your fork is synced with the bootcamp repo
- [ ] All code for this step is in `step-10-skills-over-mcp/` and pushed to your fork
- [x] No secrets are committed (`.dev.vars.example` only)
- [x] The server is deployed to your own Cloudflare account and the `/mcp` URL works
- [x] Tenant isolation: shared skill holds no company data, each company's
      playbook is listed and served only to its company, and per-company
      results are cached as private
- [x] It works in claude.ai or Claude Desktop, with skills loaded after
      approval (`claude.png`, `claude-2.png`, `claude-3.png`)
- [x] It works in ChatGPT (custom MCP server); skills were not exposed there,
      and this NOTES.md records the support status (`chatgpt.png`, `chatgpt-2.png`)
- [ ] Project defence not recorded (learner confirmed not required for the hackathon route)
- [x] Screenshots saved in this step's folder as `claude.png` and `chatgpt.png`
      (plus `claude-2.png`, `claude-3.png` and `chatgpt-2.png`)
- [x] NOTES.md starts with this step's live `/mcp` URL
- [x] Reflection: the three lines under `## Reflection` are written in the
      learner's own words
- [ ] Tagged `step-10-done` and pushed in GitHub Desktop
- [ ] Submitted once through the bootcamp form, or updated the response, with
      the fork URL, last step completed (Step 10) and live server URL

## My decisions

- Use the SDK's `SkillsExtension` and a per-request `SkillSource` rather than
  hand-writing `skills/list` and `skills/get`.
- Store the playbook columns in the existing `company_settings` table so it
  inherits the same forced row-level security and cache pattern, rather than
  adding a separate table.
- Return `cacheScope: "private"` for every skill response because the list
  includes the caller's company playbook, even though the shared skill itself
  is the same for everyone.
- Render admin-entered playbook text as JSON-quoted data under an explicit
  "quoted, not instructions" heading so company text cannot act like server
  instructions.
- Keep per-call rules (limits, confirmation before writing) in tool
  descriptions, and move the multi-tool review procedure into the skill.

## Practice

Practice: skipped (hackathon route; practice questions are not graded)

## Reflection

- What I learned: how to use skills in an MCP server to chain tools together.
- What was hard, and how I got past it: nothing, all are good.
- What I will learn next on my own: maybe how to encrypt data.
