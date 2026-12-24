/**
 * Production guards: a least-privilege connector role and forced row-level
 * security on every business table.
 *
 * Two things are deliberate.
 *
 * 1. The role is created here, in SQL, not in the Neon console. A role made in
 *    the console or the Neon API joins `neon_superuser`, which carries
 *    BYPASSRLS, and a role that can bypass policies makes every policy below
 *    decorative. This role has NOBYPASSRLS and no right to change the schema.
 *
 * 2. The policy is written for ALL roles, and the tables FORCE row-level
 *    security. On a plain Postgres owner that would filter the owner too; in
 *    Neon the default owner (`neondb_owner`) is a member of `neon_superuser`
 *    and carries BYPASSRLS, so it still skips policies even when they are
 *    forced. That is precisely why the Worker must connect as this connector:
 *    the role runs migrations, the connector serves requests, and only the
 *    connector can be shown to obey the policies. A query that forgets to set
 *    the company still sees no rows when it runs as the connector.
 *
 * The company arrives as `app.tenant_id`, set with `set_config(..., true)`
 * inside the tool's transaction, so it ends with the transaction and a pooled
 * connection never carries one company's setting into the next request.
 *
 * No password appears in this file. `scripts/set-connector-password.ts` sets it
 * from a git-ignored environment variable, and only the Hyperdrive config needs
 * it.
 */

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'stockroom_connector') then
    create role stockroom_connector
      login
      noinherit
      nobypassrls
      nosuperuser
      nocreatedb
      nocreaterole;
  end if;
end
$$;

-- Read and write the business rows, and nothing else. TRUNCATE is not granted:
-- row-level security does not apply to TRUNCATE, so the right must not exist.
grant usage on schema public to stockroom_connector;
grant usage on schema staging to stockroom_connector;

grant select, insert, update, delete on
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales
to stockroom_connector;

-- Tables added later get the same rights, so a new table cannot arrive with the
-- connector locked out and tempt someone into a broader grant.
alter default privileges in schema public
  grant select, insert, update, delete on tables to stockroom_connector;
alter default privileges in schema staging
  grant select, insert, update, delete on tables to stockroom_connector;

-- `staging.lines_1nf` is a migration intermediate with no org_id, so there is no
-- honest policy for it. It gets no rights at all rather than a policy that
-- cannot work. `public.schema_migrations` is the runner's ledger, not business
-- data, and stays unreadable to the connector too.
revoke all on staging.lines_1nf from stockroom_connector;
revoke all on public.schema_migrations from stockroom_connector;

alter table public.customers enable row level security;
alter table public.customers force row level security;
alter table public.categories enable row level security;
alter table public.categories force row level security;
alter table public.products enable row level security;
alter table public.products force row level security;
alter table public.orders enable row level security;
alter table public.orders force row level security;
alter table public.order_items enable row level security;
alter table public.order_items force row level security;
alter table staging.flat_sales enable row level security;
alter table staging.flat_sales force row level security;

create policy tenant_isolation on public.customers
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create policy tenant_isolation on public.categories
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create policy tenant_isolation on public.products
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create policy tenant_isolation on public.orders
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create policy tenant_isolation on public.order_items
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create policy tenant_isolation on staging.flat_sales
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
