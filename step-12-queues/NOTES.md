# Step 12 notes: Background Work with Queues

Live server: https://learn-mcp-step-12.mehdi-stockroom.workers.dev/mcp
Route: FDE Hackathon
Hours: in class 0 · at home 4 · total 4
Defence video: not recorded (hackathon route; Step 12 is not a defence milestone)

## What I built and how to run it

Step 11's multi-tenant server now imports orders in the background through
Cloudflare Queues. The `bulk_import_orders` tool validates CSV text, records an
import and its row ledger in Neon, sends batches of up to 50 rows to the
`learn-mcp-step-12-order-imports` queue, and returns the import ID immediately.
The same Worker consumes the queue in its `queue()` handler, writes valid rows
as real orders, records bad rows with reasons, and retries only temporary
failures. A dead-letter queue consumer marks rows failed when a message runs out
of retries, so an import still finishes.

New migration `0012_order_imports.sql` adds two business tables with forced
row-level security and no TRUNCATE rights:

- `imports`: one row per import, owned by `(org_id, import_id)`, with the
  started-by `user_id`, total `row_count`, status (`queued`, `processing`,
  `completed`, `refused`) and an optional refusal reason.
- `import_rows`: the idempotency ledger keyed by
  `(org_id, import_id, row_no)`. Each row is `pending`, `done` or `failed`,
  with its reason when it fails. Row numbers are file line numbers, so row 2 is
  the first data row after the header.

New MCP tools:

- `bulk_import_orders` (admin-only write, creates real orders): requires the
  exact header `order_number,ordered_on,customer,product,quantity`, at most
  200 data rows and 50,000 characters. It checks the write rate limit, inserts
  the import and pending row records in one transaction, sends messages with
  the Step 7 tenant envelope (`orgId`, `userId`, `requestId`) plus `importId`
  and the batch rows, and returns the import ID. If the queue send fails, the
  import is marked refused with a reason.
- `get_import_status` (read-only): returns status, finished flag, total/done/
  failed/pending counts, refusal reason and up to 20 failed rows with reasons
  (plus a truncated flag). It only shows the signed-in user's imports in the
  current company.

Queue settings in `cloudflare.config.ts`:

- Producer binding `IMPORT_QUEUE` sends to `learn-mcp-step-12-order-imports`.
- Main consumer: batch up to 5 messages, 5 second batch timeout, 3 retries,
  30 second retry delay, dead-letter queue `learn-mcp-step-12-order-imports-dlq`.
- Dead-letter consumer: batch up to 10 messages, 5 second batch timeout, 3
  retries, 30 second retry delay.

Commands:

```powershell
cd step-12-queues
npm install
npm run db:migrate      # applies 0012 to the shared and enterprise Neon branches
npm run typecheck       # builds widgets, generates cf types, runs tsc
npm test                # builds widgets, then Vitest in the Workers runtime
npm run dev             # local Worker
npm run deploy          # build widgets, then cf deploy
```

## My decisions

- Made `bulk_import_orders` admin-only; a member cannot start an import. The
  consumer re-checks membership and admin role on every batch, not only when
  the tool starts.
- Kept imports small enough for a model's context: CSV text input, 50,000
  character limit, 200 row limit and batches of 50 rows per queue message.
- Used `import_rows` with key `(org_id, import_id, row_no)` as an idempotency
  ledger, and wrote each order and its row status in the same transaction, so
  at-least-once delivery never creates a duplicate order.
- Treated invalid rows (bad date, quantity, missing customer/product, duplicate
  order number) as recorded `failed` rows that are acknowledged, not retried.
  Temporary database failures throw so Cloudflare retries and eventually uses
  the dead-letter queue.
- Added a dead-letter consumer to mark still-pending rows failed with a clear
  reason, so the import finishes instead of showing pending forever.
- Used the existing tenant resolver, tenant router and `createOrder` logic so
  row-level security and tenant routing still apply to background writes.

## Tenant isolation

- Every queue message carries the Step 7 tenant envelope built from the
  verified token when the import starts. The consumer reads the company and
  user only from that envelope, never from CSV contents or tool input.
- Before touching an import, the consumer checks that the import belongs to
  the envelope's company inside a `forTenant` transaction, so row-level
  security also hides another company's import rows.
- `test/imports.test.ts` includes a forged message naming another company's
  import; nothing is written and the other company's import is unchanged.
  `get_import_status` returns "not found" for another user's or company's
  import.
- Added `imports` and `import_rows` to the data matrix in
  `test/tenant-isolation.test.ts`, proving forced RLS, one policy per table,
  no TRUNCATE, and refused cross-company reads, deletes and inserts.

## Authority at run time

- On every batch, the consumer re-checks the user's current membership and
  admin role in the D1 auth database before writing any orders.
- If the user was removed or demoted mid-import, the remaining pending rows are
  marked failed with a refusal reason quoting why authority was gone, and
  `imports.status` becomes `refused`.
- `test/imports.test.ts` removes the user after one row was written and before
  the remaining 50 rows arrive, and separately demotes an admin mid-import.
  The remaining rows are refused instead of written.

## Deployment and resource notes

- Worker `learn-mcp-step-12`
  (`https://learn-mcp-step-12.mehdi-stockroom.workers.dev/mcp`).
- Resources new for Step 12: D1 auth database `learn-mcp-step-12-auth`
  (`d2f50834-cf5e-459c-ba71-8c98dc4919d8`), KV namespace
  `learn-mcp-step-12-settings` (`19bdafc934254d8191ec3edbbd855d93`), Neon
  branches `step-12` (`br-gentle-bird-bnv4hqpa`) and `step-12-enterprise`
  (`br-falling-math-bn895gs0`), Hyperdrive configs
  `learn-mcp-step-12-shared` (`e3b0b01244db42728ab39026769020cb`) and
  `learn-mcp-step-12-enterprise` (`52a3e85e6a5941d3a235fa87684e00f6`) with
  query caching disabled, and queues `learn-mcp-step-12-order-imports`
  (`1113e4f091134e4997bc0e02e9ddc886`) and
  `learn-mcp-step-12-order-imports-dlq` (`7bd58c5b27b44f6bb572be270731b698`).
- Step 11 resources were left untouched. Auth data was copied from Step 11's
  D1 into the new D1 database; Neon branches were copied from Step 11's
  branches.
- Worker secrets `BETTER_AUTH_URL` (the Step 12 Worker URL) and
  `BETTER_AUTH_SECRET` were uploaded from a temporary local secrets file that
  was deleted afterwards; no secrets or local environment files are committed.
- Live checks after deploy:
  - `POST /mcp` without a token returns HTTP 401 with
    `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-12.mehdi-stockroom.workers.dev/.well-known/oauth-protected-resource/mcp"`.
  - Protected-resource metadata, `/api/auth/.well-known/openid-configuration`
    and `/api/auth/jwks` return 200.
  - `npx cf queues metrics get` for both queues returned backlog count 0 and
    backlog bytes 0 after testing.

## Client testing

- **Claude** (shared company, `mehdinathani1`): imported the sample CSV with 5
  rows for City Books / Ink cartridge black. Import ID
  `f2829759-0ea7-4b91-9235-478f6f5ea93f` finished with **2 succeeded, 3
  failed**: invalid date `2026-02-31`, missing product `Missing Widget`, and
  quantity `0`. Good rows `IMP-1201-A1` and `IMP-1201-A4` were created.
  Screenshots: `claude.png` (start/status tool call) and `claude-2.png` (final
  table with failed rows and reasons).
- **ChatGPT** (enterprise company B, `mehdinathani2`): imported the sample CSV
  with 5 rows for Apex Distributors / A4 paper ream. Import ID
  `b02aa36e-2ff8-48c7-b0bf-f2568f7c74cc` finished with **2 succeeded, 3
  failed** (invalid date, missing product, invalid quantity). Screenshots:
  `chatgpt.png` (approval to start import), `chatgpt-2.png` (completed summary
  2 succeeded / 3 failed of 5) and `chatgpt-3.png` (row-by-row results and
  failure reasons).
- **Client support note:** both clients called the MCP tools and showed the
  import result and failed-row reasons. ChatGPT wrapped the tool call in its
  own approval dialog and rendered a summary table from the returned status.

## Tests and typecheck

- `npm run typecheck` passes.
- `test/imports.test.ts`: **9/9 passed**, covering CSV header/limits,
  quoted fields and line numbers, admin-only start, mixed good/bad rows,
  duplicate message idempotency, cross-company forged message and status
  privacy, removal and demotion mid-import refusing remaining rows, and the
  dead-letter consumer finishing an import with failed rows.
- `test/server.test.ts`: **13/13 passed**, including updated expected table list
  and tool annotations for the two new tools.
- `test/tenant-isolation.test.ts`: **15/15 passed**, including the two new
  tables in the forced-RLS and cross-company data matrix.
- `test/settings-members.test.ts`: **6/6 passed** on rerun.
- Final full `npm test` run: **12/12 test files passed, 84/84 tests passed**.

## Progress against Step 12 requirements

- [x] Your fork is synced with the bootcamp repo
- [ ] All code for this step is in `step-12-queues/` and pushed to your fork
- [x] No secrets are committed (`.dev.vars.example` only)
- [x] The server is deployed to your own Cloudflare account and the `/mcp` URL works
- [x] Tenant isolation: every queue message carries the tenant envelope, the consumer re-checks it before writing, and an import can't write into another company
- [x] Authority at run time: a test removes the user mid-import, and the remaining batches are refused instead of written
- [x] It works in claude.ai or Claude Desktop
- [x] It works in ChatGPT (custom MCP server)
- [x] Screenshots are committed in this step's folder as `claude.png` and `chatgpt.png` (plus numbered files), showing a bulk import being started and its status (including failed rows) in Claude and ChatGPT
- [x] NOTES.md starts with this step's live `/mcp` URL
- [x] Reflection: the three lines under `## Reflection` are written in the learner's own words
- [ ] Tagged `step-12-done` and pushed (in GitHub Desktop: **History**, right-click the commit, **Create Tag.**, then **Push origin**)
- [ ] Submitted once through the form, or your response there updated: fork URL, the last step you completed and its live server URL (see `SUBMITTING.md` section 8)

## Practice

Practice: skipped (hackathon route; practice questions are not graded)

## Reflection

- What I learned: i learned to use how data injection success or failed
- What was hard, and how I got past it: hard part is understand the backend process
- What I will learn next on my own: next may be data encryption
