/**
 * Per-company settings, stored in Neon under the same forced row-level
 * security as every other business table.
 *
 * The row is keyed by `org_id`, and the policy compares it with
 * `app.tenant_id`, set per transaction by the tenant router. The connector role
 * gets only the four row rights and no TRUNCATE, matching migration 0007's
 * guards for the earlier business tables.
 */

create table public.company_settings (
  org_id uuid primary key,
  currency text not null
    check (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start smallint not null
    check (fiscal_year_start between 1 and 12),
  sales_threshold numeric(12, 2) not null
    check (sales_threshold >= 0),
  updated_at timestamptz not null default now(),
  updated_by text not null
);

grant select, insert, update, delete on public.company_settings to stockroom_connector;
revoke truncate on public.company_settings from stockroom_connector;

do $$
begin
  execute format('revoke truncate on public.company_settings from %I', current_user);
end
$$;

alter table public.company_settings enable row level security;
alter table public.company_settings force row level security;

create policy tenant_isolation on public.company_settings
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
