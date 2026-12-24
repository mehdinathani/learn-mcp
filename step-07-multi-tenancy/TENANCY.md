# Tenancy decision record

Stockroom's sales server serves many customer companies (tenants) from one
deployment. Most are small distributors on a shared plan; one large retailer
requires its own database for compliance. This record compares the three ways to
keep tenants apart, states the model this server uses, and lists every place the
server touches company data with the plan for giving each place the right tenant
context.

Written in step 7, instruction 2, before any tenancy code changes. Code changes
start in instruction 3.

## The three isolation models

| Model | How data is kept apart | Isolation | Cost | Migrations | Noisy neighbours | Backups and restores | Compliance fit |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Shared schema with row-level security (pool)** | One set of tables in one database. Every business row carries `org_id`, and forced RLS policies compare it with `app.tenant_id`, set for one transaction. | Good when the connector role cannot bypass RLS and every query is written correctly. One missing policy or a superuser connection breaks it. | Lowest: one database and one connection pool serve everyone. | One migration file runs once. | Shared compute and connections, so one company's load can slow the rest. Needs per-company limits. | One database backup covers everyone; restoring one company means restoring all rows or filtering a dump. | Meets most contracts. Not enough when a contract demands a physically separate database. |
| **Schema per tenant (bridge)** | Each company has its own Postgres schema inside one database. Queries choose the schema by name (`search_path` or qualified table names). | Stronger logical separation, but still one database, one role, and one set of connection limits. | Medium: one database, many schemas and catalog entries. | Every migration runs once per schema (800 times for 800 companies) and must succeed on each. | Still shares database compute and connections. | One database backup, restore is database-wide. | Better separation for a moderate number of customers. |
| **Database or Neon project per tenant (silo)** | Each company has its own Neon database or project, reached through its own connection string and Hyperdrive config. | Strongest: separate databases, roles, backups and credentials. | Highest: one database per company, with its own storage and connection setup. | Every migration runs on every database from one script, and drift must be tested. | Isolated if the database has its own compute; a dedicated database removes the neighbour. | Per-company backup and restore. | Suits enterprise contracts and strict compliance requirements. |

The Neon multitenancy guide and book lesson 19.7 describe the same trade-off:
shared tables with RLS are the default for many small companies, schema per
tenant fits when logical separation is needed without a database each, and a
database per tenant fits the few customers who require it.

## Decision

Use **shared tables with row-level security for most companies**, and a
**dedicated Neon database for an enterprise tier**.

- **Shared tier (default).** Companies live in the shared Neon database behind
  the shared Hyperdrive config. Every business table keeps `org_id`, forced
  row-level security and policies on `app.tenant_id`. The Worker connects as
  `stockroom_connector`, which has `NOBYPASSRLS`. A `tenants` table records
  each company's tier and, for enterprise companies, the name of the database
  binding to use.
- **Enterprise tier.** A company that requires its own database gets a
  dedicated Neon database (a separate branch in this bootcamp) behind its own
  Hyperdrive config. The same numbered migrations run against every tenant
  database through one script.
- **One router hides the choice.** Tools call the tenant router, which returns a
  transaction scoped to the company from the token. Tool code never checks the
  tier or picks a database binding: shared and enterprise companies run the
  same tool code.
- **One deployment, no forks.** Every company uses the same Worker, the same
  tools and the same code. Isolation is enforced by the tenant module, the
  router, RLS and tests, not by a copy of the server per customer.

Schema per tenant is documented above but not used: for hundreds of small
companies it adds migration work and catalog size without the separation of a
dedicated database, and this server does not need it.

## Where the company comes from

The company comes **only from the verified token**, never from tool input. The
user chooses a company when they connect the MCP client, and that token speaks
for one company for its whole life.

1. On every `/mcp` request, `requireMcpAuth` verifies the OAuth access token and
   reads its `org` claim.
2. The tenant module resolves `{ orgId, userId, role, tier }` once per request.
   It checks the `member` row in the D1 auth database on every request, so a
   removed member or a demoted admin loses the changed right on their next
   call. It reads the tier from the `tenants` table.
3. The resolved context travels with that request (`authInfo.extra`) to the
   handler factory. There is no module-level tenant state, so two people served
   by the same Worker copy cannot see each other's data.
4. Membership decides which company's data the call may touch; the role decides
   what the call may do there (for example, admin-only tools).
5. No tool, resource or prompt accepts an `org_id`, `user_id` or company ID as
   input. To work in another company, the user reconnects and authorizes that
   company; there is no switch-company tool. `list_my_companies` only lists the
   user's memberships and says to reconnect; it never changes the company a
   token speaks for.

## Invitations and the no-email limit

This bootcamp server has no email provider, so it cannot send invitation emails
and cannot prove that an invited person owns the email address.

- `invite_member` creates a pending invitation in the caller's company and
  returns an accept link (`/accept-invitation?id=...`). The admin shares that
  link by hand. The invitation expires after seven days.
- `/accept-invitation` requires a signed-in account whose email address matches
  the invitation's email (case-insensitive). A signed-out visitor signs in or
  creates an account first; a signed-in account with a different email is
  refused and offered a sign-out button.
- **The limit:** email verification is off (`requireEmailVerification: false`)
  because there is no email provider. "Verified email" here means the signed-in
  account's email matches the invitation, not that ownership was proven. Anyone
  who can create an account with an invited address before the real person does
  could accept that invitation. For a real client, turn on email verification
  or per-company SSO (instruction 6) so ownership is checked before membership
  is granted.
- Acceptance calls Better Auth's own accept endpoint with the browser session
  cookie, so it re-checks status, expiry and email match. Removal through
  `remove_member` deletes the membership and clears that company from the
  removed user's sessions; the per-request tenant check refuses their existing
  token on the next call.

## Per-company single sign-on (instruction 6)

This step adds Better Auth's SSO plugin (the `@better-auth/sso` package) so a
company can link one OIDC identity provider to its organization.

- **How this differs from the step 4 SSO setup.** Step 4 (the optional prompt in
  step 4) could register an identity provider, but the provider was not tied
  to a company: it had no `organizationId`, and signing in through it did not
  give the person any company. Here the provider row stores the company's id,
  and only a signed-in admin of that company can register or link it
  (Better Auth checks membership and the admin role against the organization
  you pass). A sign-in through the provider provisions the person into that
  company as a **member** (the `organizationProvisioning.defaultRole` is
  `member`), so they land in the company whose identity provider they used.
- **What SSO does and does not change.** SSO proves identity from the
  company's own identity provider. It does not replace any rule from the
  rest of this record: membership and role are still re-checked on every
  request, the company still comes from the verified token, and no tool
  accepts a company ID. Existing memberships are kept: provisioning adds a
  membership only if the person is not already a member, so a person who
  belongs to two companies does not lose the other membership.
- **A person with two companies.** If the provider belongs to company B, a
  sign-in through it adds or keeps a membership in B and makes B the
  active company on the new session. The person's other memberships are kept.
  Because they belong to more than one company, the post-login company picker
  still asks them to choose which company the connection should work in, so
  the token always ends up speaking for a company they belong to.
- **This server has no email verification** (no email provider), so an
  existing account with the same email as an SSO identity is not implicitly
  linked to that identity; the person signs in with their existing account.
  For a real client with email verification, linking an existing account to
  the SSO identity is the standard behavior.

## Every place this server touches company data

| Place | What company data or decision is here | Step 6 state | Step 7 plan |
| --- | --- | --- | --- |
| **MCP tools** (`src/index.ts`) | Sales tools (`describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order`) and `list_company_members` act on one company. None accepts a company or user ID. | `resolveTenant` puts a `Tenant` in `authInfo.extra`; the handler factory closes over it. `list_company_members` checks `role === "admin"`. | Pass the full `{ orgId, userId, role, tier }` context to the handler factory. Keep all inputs free of company and user IDs. Add admin checks and clear 403-style refusals to admin-only tools (`update_company_settings`, `invite_member`, `remove_member`). |
| **MCP resources and prompts** | Any resource or prompt that reads or changes company data. | None registered yet. | Give them the same request tenant context from the handler factory. Tenant-scoped resource URIs must include the company, and lookup must still check it against the context. Never accept a company from a URI the caller chooses. |
| **SQL queries and transactions** (`src/db.ts`, `src/orders.ts`, `src/sales.ts`, `src/schema.ts`) | Every business query reads or writes company rows in Neon. | `forTenant(orgId)` opens a transaction and calls `set_config('app.tenant_id', orgId, true)`. Queries also filter `org_id`; the connector role cannot bypass RLS. | Replace the direct single-binding path with the tenant router. Shared companies keep the shared Hyperdrive binding and transaction-local RLS setting; enterprise companies use their own binding to their own database. Tool code receives a scoped client and never sees the tier. Add company settings, invitations and tenants tables under the same RLS rules. |
| **D1 auth database** (`AUTH_DB`) | Users, sessions, organizations, members, roles, invitations and OAuth data. `attachPersonalCompany` creates a company and admin on first sign-in; `resolveTenant` reads membership and role fresh; `listCompanyMembers` reads the company's members; the token's `org` comes from the session's active company at consent time. | One D1 database. Membership checks happen on every request. | Keep identities, memberships and roles in one D1 auth database for all tiers. Invite and remove tools write through Better Auth's database adapter inside the tenant context after checking the caller's admin role themselves. The server sends no email, so an invitation can be accepted only by a signed-in user whose verified email matches it; this limit is written down here and enforced on the accept page. |
| **Workers KV** | Per-company settings and other cached values. | Not used yet. | Every key is built with `tenantKey(ctx, ...parts)`, which starts with `org:<orgId>:`. Company settings use `tenantKey(ctx, "settings")` (`org:<orgId>:settings`), are cached there and cleared when settings change. No unscoped key and no shared key that holds one company's data. |
| **Logs and error messages** | Diagnostic output must not become a second copy of business data or secrets. | `src/index.ts` and `src/db.ts` log only error codes or names, never messages, rows, tokens or connection strings. Missing-row errors read the same for another company's row as for a row that does not exist. | Keep logging codes and safe identifiers (`orgId`, `requestId`) only. Never log row values, SQL parameters, invitation emails beyond what the admin already supplied, tokens, connection strings or passwords. |
| **OAuth and token issuance** (`src/auth.ts`, `src/auth-options.ts`) | Access tokens carry the company in the `org` claim; the consent reference is the session's active company; the resource URL binds the token to this server. | One company per connection, taken from the session when authorizing. | Keep the same flow. The token's `org` stays a hint about which company was chosen; the per-request database membership check remains the authority. Working in another company means authorizing that company and getting a new token. |
| **Background work, Durable Objects and events** | Queue messages, Workflow runs, Durable Objects, tasks and events have not been added yet. | None yet. | Use `TenantEnvelope` (`{ orgId, userId, requestId }`) on every message, run, task and event; `tenantKey` for KV keys; `tenantObjectName(ctx)` for Durable Object names. Handlers re-check current membership and role before each consequential action, and stop with a recorded reason if the right is gone. Scheduled work with no user runs under a least-privilege service identity and says so in the audit log. |
| **Scripts and tests** (`scripts/`, `test/`) | Migrations, seeding and connector password setup use the owner connection and can bypass RLS; tests must prove the Worker does not. | Scripts use owner `DATABASE_URL`; tests use the connector through local Hyperdrive. | Add a migration script that applies every pending migration to all tenant databases (shared and enterprise). Seed each tier's test company as needed. Build `test/tenancy/` with a shared company and a dedicated company trying every way across the line. Never use the owner role to prove RLS. |
| **HTTP routes and pages** (`/api/auth/*`, `/.well-known/*`, `/sign-in`, `/consent`, `/mcp`) | Sign-in and consent pages choose the active company for the session; `/mcp` resolves the tenant from the verified token. | `attachPersonalCompany` sets the active company; consent uses it as the reference; `/mcp` runs `requireMcpAuth` and `resolveTenant`. | Keep tenant resolution at the `/mcp` boundary. Add the invitation accept page with a signed-in session and verified-email match before creating the membership. Pages never read a company from a query parameter or a cookie the user can edit. |

## Rules for every later step

- The company comes from the verified token only; no tool, resource or prompt
  accepts a company or user ID.
- The tenant module resolves and re-checks membership and role on every request;
  handlers receive the resolved context and never read the token themselves.
- Only the tenant router opens a transaction and sets `app.tenant_id`; tools
  never import a database driver or read the tier.
- Every cache key, object name, queue message, workflow parameter, task and
  event carries the company through the tenant helpers.
- Migrations reach every tenant database through the migration script, and the
  cross-tenant suite keeps passing in CI.

## Cross-tenant test results

The suite is `test/tenancy/cross-tenant.test.ts` and runs with `npm test` in
the Workers runtime. It creates two companies in the D1 auth database and
seeds one customer, category, product, order and flat-sales row for each:

- **Company A** on the shared tier (`tenants` row `shared`, `HYPERDRIVE`), so
  its rows live in the shared Neon database under forced row-level security.
- **Company B** on the enterprise tier (`tenants` row `enterprise`,
  `HYPERDRIVE_ENTERPRISE`), so its rows live in its own Neon database.

Every test signs in as the company A user (admin) and tries to reach company
B's data or act outside company A. All 10 tests pass:

| Attempt | Expected | Result |
| --- | --- | --- |
| Company B's own token calls `list_orders` | B sees its one order | Passes (control case) |
| `list_orders` as A | Only A's order and figures; none of B's customer, product, category or order number appear | Passes |
| `list_orders` as A filtered by B's customer name | No orders | Passes |
| `list_orders` as A filtered by B's product name | No orders | Passes |
| `create_order` as A with B's customer and A's product | Refused; A's order count unchanged | Passes |
| `answer_business_question` (`top_products`) and `get_sales_summary` (`customer`) as A | Only A's product and customer; none of B's | Passes |
| `list_my_companies` and `list_company_members` as A | Only company A and its one member email; no B company or member | Passes |
| `get_company_settings` twice as A, then check KV | Cached under `org:<A>:settings`; `org:<B>:settings` does not exist | Passes |
| `update_company_settings` as A (currency to `PKR`) | Only A changes; B has no settings row and its KV key stays empty | Passes |
| A query with its `WHERE` clause removed, run in A's tenant context | RLS still returns only A's one order | Passes |
| Token for A's user that claims company B (`org` claim) | HTTP 403 before any tool runs, "not a member" | Passes |
| Remove A's member row, then call `list_orders` with A's old token | HTTP 403, "not a member" | Passes |

The suite also tries guessed foreign IDs: B's order number, customer, product
and category values used as filters and arguments return nothing or are
refused, and a guessed order ID is not accepted by any tool (no tool takes an
order or company ID as input).

**Resources and prompts.** This step's server registers no MCP resources or
prompts (the notes resources from step 3 were removed when the sales database
replaced KV notes in step 5), so there are no note or resource URIs to probe.
When a later step adds resources or prompts, their handlers must take the same
request tenant context and their URIs must include the company, and this suite
must add the cross-tenant URI checks then.

The `WHERE`-removed test is a real seeded bug check: the query omits
`org_id`, and only the transaction-local RLS setting and the connector role
without `BYPASSRLS` keep it to company A's rows.
