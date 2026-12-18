# Step 06 — Notes

**Live /mcp:** https://learn-mcp-step-06.mehdi-stockroom.workers.dev/mcp

**Status:** deployed and tested live in Claude and ChatGPT. `npm run typecheck` exits 0 and `npm test` passes 24/24 in 3 files, including the data matrix and the owner-bypass query check. Screenshots are saved as `claude.png`, `claude-paging.png`, `chatgpt.png` and `chatgpt-paging.png`.

## What I built

Stockroom's step 5 sales server, made production-ready.

- **Worker:** `learn-mcp-step-06`, `compatibilityDate` `2026-12-15` (the installed workerd refuses newer dates), its own D1 `learn-mcp-step-06-auth`, and Neon branches `step-06` (production) and `step-06-dev` (local and tests).
- **Connection:** `src/db.ts` uses the `HYPERDRIVE` binding when present and falls back to `DATABASE_URL` for scripts. Local runs read the connector's connection string from a git-ignored `.env.hyperdrive`; the deployed Worker gets it from Hyperdrive.
- **Roles:** `neondb_owner` runs migrations and scripts; `stockroom_connector` serves the Worker, with `NOBYPASSRLS`, no schema `CREATE`, and only SELECT/INSERT/UPDATE/DELETE on the six business tables.
- **Migrations:** `0006_tenant_role_and_rls.sql` creates the connector and forces RLS on every business table; `0007_close_gaps.sql` removes TRUNCATE from both roles, revokes function EXECUTE, and removes the default grants that would otherwise follow a future view.
- **Tenancy:** `forTenant(orgId, work)` opens one transaction, runs `set_config('app.tenant_id', $1, true)` with the company from the verified token, and commits or rolls back. Every tool uses it.
- **Tools added:** `list_orders` (filters and cursor pagination, summary of the whole filtered set), `get_sales_summary` (month, product, customer), and `create_order` (strict validation, one transaction, price copied from the catalogue, non-destructive annotation). The step 5 read tools remain.

## Why the connector role, not the owner

`neondb_owner` is a member of `neon_superuser` and has `BYPASSRLS`, so it skips the policies even when they are forced. That is not a bug in the migration; it is why the Worker must not connect as the owner. Checked on `step-06-dev` as the connector:

| Check | Result |
| --- | --- |
| No company set, `select count(*) from orders` | 0 rows |
| Company set to the demo company | 151 rows |
| Insert a row for another company | `42501` (row-level security) |
| `staging.lines_1nf`, `CREATE TABLE`, `TRUNCATE` | all `42501` |

## Gaps closed (book lesson 19.10)

| Gap | What closes it |
| --- | --- |
| TRUNCATE ignores RLS | `0007` revokes TRUNCATE from the owner role and the connector on all six business tables; a catalog test fails if either can truncate. |
| SECURITY DEFINER functions run as their owner | `0007` revokes EXECUTE from PUBLIC and the connector in `public` and `staging`, and makes that the default for new functions. A catalog test fails if any is reachable. |
| A view without `security_invoker` runs as its owner | `0007` removes the connector's default table grants, so a new view is not granted by accident; a catalog test fails if the connector can select a view without `security_invoker=true` or any materialized view. |
| Existence leaks through different errors | `create_order` returns one message for a missing customer or product and the same message when the row belongs to another company. |
| Row values in logs | `databaseError` and the connection error listener log only an error code or name, never the message that can quote a row. |

## The data matrix and the three planted bugs

`test/tenant-isolation.test.ts` acts as company A against company B's rows: every table (read, delete, insert, composite foreign key), every read tool, both companies' cursors, and one write. A second block connects as the Neon owner, which bypasses RLS, runs each reviewed query for company A, and requires exactly the connector's answer.

Each bug was planted on the dev branch, the named check was run, and the bug was removed. The full suite was green again afterwards (24/24).

| Planted bug | Matrix (connector, RLS active) | Query hygiene (owner, RLS bypassed) | Observed failure |
| --- | --- | --- | --- |
| 1. `categories` policy changed to `WITH CHECK (true)` | **Caught** | — | `AssertionError: promise resolved "Result{ command: 'INSERT', …(9) }" instead of rejecting` — company A's insert for company B was accepted. Policy reverted. |
| 2. `list_orders` changed to call `withDatabase` instead of `forTenant` | **Caught** | — | `AssertionError: expected null to be truthy` at the beta cursor — with no company set, RLS returned no rows at all. Code reverted. |
| 3. `list_orders` SQL changed from `o.org_id = $1` to `$1::uuid is not null` | **Not caught (passed)** | **Caught** | Hygiene: `AssertionError: expected { orders: [ { …(6) }, …(24) ], …(2) } to deeply equal { Object (orders, summary, ...) }` — the owner saw every company's orders, the connector saw only company A's. Code reverted. |

Bug 3 is the point of the second check: RLS hides the missing filter, so only running the same SQL as a role that bypasses RLS proves the query is right on its own.

## How to run and test

```powershell
cd step-06-neon-production
npm install
npm run dev                  # cf dev, http://localhost:5173/mcp
npm run typecheck            # cf workers types && tsc --noEmit
npm test                     # 24 tests, Workers runtime, real Neon dev branch
npm run db:migrate           # apply db/migrations/*.sql to the branch in .dev.vars
npm run db:connector-password
npm run db:seed -- --org <company-uuid>
```

`.dev.vars`, `.env.deploy` and `.env.hyperdrive` are git-ignored and hold the connection strings and the connector password. The connector password is URL-safe base64 on purpose: a `/` in the local Hyperdrive connection string is rejected by the Workers URL parser.

## Session log

### 2026-12-17 — Production guards, tools and the matrix

- Done: created the connector role and forced RLS in `0006`; switched `src/db.ts` to Hyperdrive with `forTenant`; added `list_orders`, `get_sales_summary` and `create_order`; added `0007` for the lesson 19.10 gaps; wrote the data matrix and owner-bypass checks. Typecheck 0, tests 24/24.
- Failed (exact error): the first connector password was base64 and contained `/`. The local Hyperdrive emulation rebuilt the connection string with the raw character, and workerd threw `Invalid URL string.` Regenerated the password as base64url, reset it on the dev branch, and the tests connected.
- Failed (exact error): `could not determine data type of parameter $1` in the connector-password script, because `format(... %L, $1)` had no type. Fixed with `$1::text`.
- Failed (exact error): the first matrix run timed out at 30 s per test. The tests open real Neon connections through the local Hyperdrive proxy, and the full file takes about four minutes; the long tests now set their own timeouts.
- Found: `neondb_owner` has `BYPASSRLS` through `neon_superuser`, so forced RLS does not filter it. Tests now connect as `stockroom_connector`; the catalog test asserts the connector has no bypass.

### 2026-12-18 — Deployed and tested in Claude and ChatGPT

- Created the Hyperdrive config for the production `step-06` branch with query caching disabled (`id 89b9780ca1d04f738a27171f30b21b2e`) and bound it to `HYPERDRIVE` in `cloudflare.config.ts`. Local runs still read `.env.hyperdrive`; `hyperdrive.json` was deleted after creating the config.
- Applied `0006_tenant_role_and_rls.sql` and `0007_close_gaps.sql` to the `step-06` branch and set the connector role's password there.
- Deployed `learn-mcp-step-06` with the remote D1 `learn-mcp-step-06-auth` and the Worker secrets. Live checks: unsigned `POST /mcp` returned 401, `GET /sign-in` returned 200, and `GET /.well-known/oauth-protected-resource` returned 200.
- Signed in through Claude with `mehdinathani1@gmail.com`, which created the company, then seeded that company on the `step-06` branch (8 customers, 5 categories, 8 products, 151 orders, 152 order lines).
- **Claude:** `list_orders` paged with the cursor (page 2 older than page 1, summary unchanged at 151 orders), `get_sales_summary` by month totalled 402,460 across 151 orders, and `create_order` created `ORD-20261218-48D243` for Rana Traders (2 A4 paper ream + 1 Ballpoint pen box, total 2,900). Verified in Postgres: right company, two lines, prices from the catalogue.
- **ChatGPT:** listed 152 orders and 405,360 total (after the Claude order), paged to page 2 starting at ORD-0137, and created `ORD-20261218-CD89D5` for City Books (1 Stapler heavy duty + 3 Shipping labels roll, total 3,100). Verified in Postgres.
- The first Claude "List my orders" ran before seeding and returned no orders; the next lookup after seeding returned the company's orders.
- Screenshots saved in this folder: `claude.png`, `claude-paging.png`, `chatgpt.png`, `chatgpt-paging.png`.

**Next session starts here:** write the Reflection below in my own words, review the diff, commit, tag `step-06-done` and push in GitHub Desktop.

## Reflection

- **What I learned:** I learned how to create and manage a Neon database for MCP servers.
- **What was hard and how I got past it:** Managing different branches of Neon and the parent/child concepts.
- **What I will learn next on my own:** I want to learn how to make sure data is secure for each company and whether we can add role-based access in MCP.
