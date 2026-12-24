# Step 07 notes: Multi-tenancy

Live server: https://learn-mcp-step-07.mehdi-stockroom.workers.dev/mcp
Route: FDE Hackathon
Hours: at home 3 · total 3

## What I built and how to run it

Stockroom's step 6 server, turned into a multi-tenant server. Every company still
uses the same Worker and the same tools; the server picks the company's data and
database from the verified token.

- **Isolation decision:** `TENANCY.md` compares shared schema with row-level
  security, schema per tenant and database per tenant. The server uses shared
  tables with forced RLS for the shared tier and a dedicated Neon database for
  an enterprise tier.
- **Tenant context:** `src/tenant.ts` resolves `{ orgId, userId, role, tier }`
  from the token's `org` claim and re-checks membership and role in D1 on every
  request. No tool, resource or prompt accepts a company or user ID.
- **Tenant registry and router:** D1 migration `0002_tenants.sql` adds the
  `tenants` table (`org_id`, `tier`, `database_binding`). A missing row defaults
  to shared `HYPERDRIVE`; company B has `enterprise` and
  `HYPERDRIVE_ENTERPRISE`. `forTenant(tenant, work)` in `src/db.ts` opens one
  transaction, sets `app.tenant_id`, and picks the binding from the tenant
  context. Tools pass the full tenant and never read the tier.
- **Company settings:** `0008_company_settings.sql` adds `company_settings` with
  forced RLS. Settings are cached in Workers KV under `org:<orgId>:settings` and
  the cache is cleared on update. `update_company_settings` is admin-only.
- **Members and invitations:** `invite_member` and `remove_member` are admin-only
  and write through Better Auth's database adapter. `/accept-invitation`
  requires a signed-in account whose email matches the invitation. This server
  sends no email, and that limit is written in `TENANCY.md`. `list_my_companies`
  tells the user to reconnect to work in another company; there is no
  switch-company tool. `/select-company` lets a user in two companies pick one.
- **Per-company SSO:** `migrations/0003_sso.sql` and `src/sso.ts` add
  `@better-auth/sso`, link a provider to the company's organization, show the
  admin page `/company-sso`, and provision a new SSO user into that company as a
  member.
- **Cross-tenant suite:** `test/tenancy/cross-tenant.test.ts` has 10 tests with
  company A on shared and company B on dedicated. They check reads, filters,
  writes, cursors, settings and KV keys, a token claiming another company, and
  access after removal. Results are recorded in `TENANCY.md`.

### How to run and test

```powershell
cd step-07-multi-tenancy
npm install
npm run dev                  # cf dev, http://localhost:5173/mcp
npm run typecheck            # cf workers types && tsc --noEmit
npm test                     # 54 tests in 8 files
npm run db:migrate           # apply db/migrations/*.sql to shared and enterprise
npm run db:connector-password
npm run db:seed -- --org <company-uuid>
```

The test files run one at a time (`fileParallelism: false` in
`vitest.config.ts`) and the owner-hygiene checks reuse one connection per role
because every test talks to real Neon over the network. The full suite passes
**54/54 tests in 8 files** (about 5.6 minutes); `npm run typecheck` exits 0.

## My decisions

- Shared tables with forced RLS for most companies, and a dedicated Neon
  database with its own Hyperdrive config for the enterprise tier. Schema per
  tenant was documented and rejected because it adds migration work without the
  separation of a dedicated database.
- One tenant router hides the tier from every tool, so tool code is identical
  for both tiers.
- The company comes only from the verified token. Switching companies means
  reconnecting and choosing the company in the OAuth flow, not a tool argument.
- The server has no email provider, so invitations are accepted only by a
  signed-in account whose email matches; this limit is recorded in `TENANCY.md`.
- The test runner is serialized and the owner-hygiene reads are batched to stop
  Neon dropping connections when many test files and queries run at once.

## Live deployment and verification

- **Deployment:** `learn-mcp-step-07` at
  `https://learn-mcp-step-07.mehdi-stockroom.workers.dev`. Bindings: D1
  `learn-mcp-step-07-auth`, KV `learn-mcp-step-07-settings`, shared Hyperdrive
  `813281beadb541749dbc9f5bebc7257a` (production `step-07` branch, caching off)
  and enterprise Hyperdrive `fc88b98c394840f3835ae66f5bba1460` (dedicated
  enterprise database). Unsigned `POST /mcp` returns 401, discovery returns 200
  and `/sign-in` returns 200.
- **Users:** user A (`mehdinathani1@gmail.com`, company
  `8402448f-ef93-4241-b140-4756a4bbe874`) is on the shared tier with
  `HYPERDRIVE`; user B (`mehdinathani2@gmail.com`, company
  `af9ad478-0b06-4016-8264-cdab099d4782`) is on the enterprise tier with
  `HYPERDRIVE_ENTERPRISE`. Both companies were seeded with 151 orders on their
  own database.
- **Admin settings:** in Claude, A updated settings to EUR, fiscal year July (7)
  and threshold 5000. Checked in the shared Neon database and KV key
  `org:8402448f-...:settings`.
- **Member refusal:** A invited B to company A as a member; B accepted on the
  signed-in page. In ChatGPT, B reconnected and chose company A from the company
  picker, saw company A's settings, and the admin-only settings update was
  refused with a 403-style message. Company A's settings stayed unchanged.
- **Company picker and dedicated database:** B reconnected and chose company B.
  Settings showed the defaults (USD, January, 0), and B saw its own canary order
  `ORD-ENT-ONLY-001` and 152 orders, proving queries reached the dedicated
  enterprise database.
- **Cross-company refusal:** A added a shared-only canary `ORD-SHARED-ONLY-001`.
  Claude (A) saw `ORD-SHARED-ONLY-001` and could not find `ORD-ENT-ONLY-001`;
  ChatGPT (B) saw `ORD-ENT-ONLY-001` and could not find `ORD-SHARED-ONLY-001`.
- **Screenshots saved in this folder:** `claude.png`, `claude-refusal.png`,
  `chatgpt.png` and `chatgpt-own.png`.

## Session log

- Production branch credentials: `.env.prod-db` first pointed at the dev host;
  changed it to the full production `step-07` connection string, reran
  `scripts/migrate.ts` (applied `0008_company_settings.sql`) and
  `scripts/set-connector-password.ts`, then checked `stockroom_connector` login
  on the production and enterprise hosts.
- Hyperdrive create: the first `hyperdrive.json` had the full connection string
  in the password field. Reset it with only the 48-character connector password,
  created `learn-mcp-step-07-shared`, and deleted `hyperdrive.json`.
- Full test run flakiness: parallel test files and many short-lived connections
  caused Neon TLS/connection drops. Serializing files, batching read-only owner
  checks to one connection per role, batching the matrix deletes/refused inserts
  with savepoints, and using 60s test timeouts brought the full suite to 54/54.

## Practice

Practice: (left blank for now)

## Reflection

- **What I learned:** How to store separate data for each company and keep it secure.
- **What was hard, and how I got past it:** Logging in with different users and connecting each client to its own company.
- **What I will learn next on my own:** Role-based access control.
