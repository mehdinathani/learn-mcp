# Step 13 notes: Durable Jobs with Cloudflare Workflows

Live server: https://learn-mcp-step-13.mehdinathani2.workers.dev/mcp
Route: FDE Hackathon
Hours: in class 0 · at home 4 · total 4
Defence video: not recorded (hackathon route; Step 13 is not a defence milestone)

## What I built and how to run it

Step 12's multi-tenant server now runs a durable year-end sales report as a Cloudflare Workflow, `generate_sales_report`, declared with `exports.workflow` and bound with `REPORT_WORKFLOW` in `cloudflare.config.ts`. The Workflow is split into named, retryable steps whose results are saved by Cloudflare:

- `prepare report`: moves the report row from `queued` to `running`.
- `read orders page N`: reads one year of the company's order lines in keyset pages of 100 lines, ordered by `(ordered_on, order_id, line_no)` and filtered by `ordered_on` within the year; the step result is the page plus its cursor.
- `compute monthly totals`, `compute product totals`, `compute customer totals`: pure totals computed from the saved page results.
- `save report`: writes the summary, monthly totals, product totals and customer totals to the `reports` row and moves it to `awaiting_approval`.
- `wait for manager approval`: `step.waitForEvent` waiting for the `report-approval` event, with a 24-hour timeout; on timeout it records the report as `refused` with a clear reason instead of publishing.
- `publish report`: re-checks the approver's and starter's current authority in D1, then updates the report row with `for update` so retries are idempotent and a finished report is never published twice.

New migration `0013_reports.sql` adds the `reports` table in Neon with `org_id` in its key, forced row-level security and the tenant isolation policy, connector grants and TRUNCATE revoked.

New MCP tools:

- `start_sales_report`: creates the `reports` row owned by the signed-in user and the random report UUID, starts the Workflow with the Step 7 tenant envelope (`orgId`, `userId`, `requestId`) plus `reportId` and `year`, and returns `{ reportId, year, status: "queued" }` right away.
- `get_report_status`: read-only; returns the report status, current step, Workflow status, error/refusal reason, approver and publish time, plus a short summary with monthly totals and the top 10 products and customers (and total product/customer counts). It only shows the signed-in user's own reports in the current company.
- `approve_report`: admin-only; checks that the report is `awaiting_approval` and belongs to the current company, then sends the sealed approval event with the approver's user ID to that Workflow instance. It refuses another company's report, non-admins, already published/refused/failed reports and reports not yet waiting.

Commands:

```powershell
cd step-13-cloudflare-workflows
npm install
npm run db:migrate      # applies 0013 to the shared and enterprise Neon databases
npm run typecheck       # builds widgets, generates cf types, runs tsc
npm test                # builds widgets, then Vitest in the Workers runtime
npm run dev             # local Worker
npm run deploy          # build widgets, then cf deploy
```

## My decisions

- Used one Workflow per report with a random report UUID as both the Workflow instance ID and the `reports` row key, so `start_sales_report` can return the ID immediately and status/approval can find the run by ID.
- Made every step idempotent: reads are pure queries, progress marks are scoped updates, `save report` uses guarded updates, and `publish report` locks the row `for update` and returns the existing terminal status on a re-run.
- Kept the status response small for a model's context: monthly totals plus only the top 10 products and customers, with counts of the rest.
- Waited 24 hours for approval with `step.waitForEvent`; timeout ends as `refused` and never publishes. Any non-timeout error is rethrown so the Workflow's retry policy handles it.
- Applied the Step 7 tenant envelope to every run and scoped every query through the tenant router, so Workflow steps run under the starter's company and row-level security.
- Re-checked authority at run time inside `publish report`: the approver must still be a member with the `admin` role, and the user who started the report must still be a company member; otherwise the report becomes `refused` with the reason.
- Added the three report tools to the copied server tests' expected tool list, annotations and table list, and added `test/reports.test.ts` using the Cloudflare Vitest plugin's Workflow introspection (`introspectWorkflow`, `mockStepError`, `forceEventTimeout`).
- Because the first Cloudflare account reached the free-plan limits (10 D1 databases and 10 Hyperdrive configs), moved Step 13 to a second free Cloudflare account (`second-account` profile) with its own `mehdinathani2.workers.dev` subdomain. Placeholder Step 13 D1/KV/queues created on the first account before the switch are unused.

## Tenant isolation

- Every Workflow run carries the Step 7 tenant envelope built from the verified token when `start_sales_report` is called; every step reads the company only from that envelope, never from tool input.
- `get_report_status` filters by `(org_id, report_id, user_id)`, so another company or another user in the same company sees "not found".
- `approve_report` checks the report row in the current tenant's schema with row-level security, so another company's run is refused, and checks `tenant.role === "admin"` for the caller.
- `test/reports.test.ts` covers another company trying to read status and approve a report, and a same-company non-admin trying to approve; both are refused and the report stays waiting for its own admin.
- `reports` was added to the copied schema expectations in `test/server.test.ts`.

## Authority at run time

- `publish report` re-checks in D1 that the approver is still an admin and the starter is still a member immediately before publishing.
- `test/reports.test.ts` demotes the approver between `approve_report` and the publish step: the Workflow ends as `refused` with "approver is no longer an admin" and the report is not published. A later approval attempt is refused too.
- The timeout test forces the approval wait to time out and verifies the run ends `refused`, not published.

## Deployment and resource notes

- Worker `learn-mcp-step-13` is deployed on the second free Cloudflare account (`second-account` profile, subdomain `mehdinathani2.workers.dev`) at `https://learn-mcp-step-13.mehdinathani2.workers.dev/mcp`.
- Step 13 resources on that account: D1 `learn-mcp-step-13-auth` (`289543f1-2d91-4d5f-ab95-9ef0f2adcf25`) with auth migrations applied; KV `learn-mcp-step-13-settings` (`e10265aad0d240bd96e8ae2b9225485e`); queues `learn-mcp-step-13-order-imports` (`fea6aa0d458d4256acca1c17506605d5`) and `learn-mcp-step-13-order-imports-dlq` (`d36aa5d622714f4383da4f2939173f72`); Hyperdrive configs `learn-mcp-step-13-shared` (`0bdb23f167f7468ca207fab859d7a507`) and `learn-mcp-step-13-enterprise` (`0d5b786ff10745058bb1b760451f04d9`) with query caching disabled.
- Neon: shared branch `step-13` (`br-steep-sound-bnwheml2`) in project `shy-sunset-44208418`, and enterprise project `learn-mcp-step-13-enterprise` (`fragrant-morning-11439444`, default branch `main` `br-autumn-mouse-bn0e3he0`); migration `0013_reports.sql` is applied to both. The Neon connector password was rotated with `npm run db:connector-password` (value never printed).
- Worker secrets `BETTER_AUTH_URL` (the Step 13 Worker URL) and `BETTER_AUTH_SECRET` were supplied on first deploy through a temporary git-ignored `.env.deploy` file, which was deleted afterwards; no secrets or local environment files are committed.
- Live checks after deploy:
  - `POST /mcp` without a token returns HTTP 401 with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-13.mehdinathani2.workers.dev/.well-known/oauth-protected-resource/mcp"`.
  - `npx cf workflows instances list --workflow-name generate_sales_report` shows the Claude and ChatGPT runs as `complete`, plus one extra ChatGPT-started run still waiting for approval (it will be refused when its 24-hour timeout passes).
- Seeded the new signed-in company's demo data with `npm run db:seed -- --org <company-id>` (151 orders, 8 customers, 8 products, spanning 2025–2026).

## Client testing

- **Claude** (company seeded with demo data): started a 2026 report, checked status until `awaiting_approval`, saw the summary (PKR 370,470.00 revenue from 138 orders and 139 order lines; best month March), asked before publishing, then approved; the report became **published** on 2 January 2027. Screenshots: `claude.png` (published confirmation), `claude-01.png` (start), `claude-02.png` (awaiting approval and summary), `claude-03.png` (top products/customers and approval prompt). Sidebars were cropped out.
- **ChatGPT** (custom MCP server, same seeded company): started a 2026 report, reached `Awaiting approval` with report ID `88369dec-d93a-46d9-a92b-83d6491cb3f3`, approved, and showed the Workflow steps (Start report, Generate summary, Await approval, Approve report, Final status check) ending **Published**. Screenshots: `chatgpt.png` (published details), `chatgpt-01.png` (awaiting approval), `chatgpt-02.png` and `chatgpt-03.png` (summary details). Sidebars were cropped out.
- **Client support note:** both clients called the new tools correctly. Claude treated publishing as a consequential action and asked for confirmation first; ChatGPT also asked before approving and displayed the approval flow and report summary.

## Tests and typecheck

- `npm run typecheck` passes.
- `test/reports.test.ts`: **5/5 passed**, covering: the full report over two pages of 100 lines with weighted totals by month/product/customer, status and publish lifecycle, admin-only approval and cross-company refusal, retried failed steps (`read orders page 1` and `save report`) with no duplicate report, forced approval timeout ending as refused, and demoting the approver between approval and publish ending as refused without publishing.
- `test/server.test.ts`: **13/13 passed** after adding the `reports` table, the three report tools and their annotations to the expected lists.
- Full `npm test` run: 12 files passed and `test/server.test.ts` failed 2 outdated expectations; after fixing those, `test/server.test.ts` passed 13/13. All 13 test files pass (89 tests).

## Progress against Step 13 requirements

- [x] Your fork is synced with the bootcamp repo
- [ ] All code for this step is in `step-13-cloudflare-workflows/` and pushed to your fork
- [x] No secrets are committed (`.dev.vars.example` only)
- [x] The server is deployed to your own Cloudflare account and the `/mcp` URL works
- [x] Tenant isolation: every Workflow run carries the tenant envelope, and status and approval tools refuse another company's runs
- [x] Authority at run time: a test demotes the approver between approval and publish, and the report is not published
- [x] It works in claude.ai or Claude Desktop
- [x] It works in ChatGPT (custom MCP server)
- [x] Screenshots are committed in this step's folder as `claude.png` and `chatgpt.png` (plus numbered files), showing a report being started, checked until it finishes, and approved in Claude and ChatGPT
- [x] NOTES.md starts with this step's live `/mcp` URL
- [x] Reflection: the three lines under `## Reflection` are written in the learner's own words
- [ ] Tagged `step-13-done` and pushed (in GitHub Desktop: **History**, right-click the commit, **Create Tag…**, then **Push origin**)
- [ ] Submitted once through the form, or your response there updated: fork URL, the last step you completed and its live server URL (see `SUBMITTING.md` section 8)

## Practice

Practice: skipped (hackathon route; practice questions are not graded)

## Reflection

- What I learned: how to work in workflow with mcp
- What was hard, and how I got past it: nothing just have to create a new account
- What I will learn next on my own: i guess data encryption
