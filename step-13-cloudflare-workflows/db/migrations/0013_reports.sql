/**
 * Durable year-end sales reports for step 13.
 *
 * `reports` holds one report per Workflow instance: the report ID is also the
 * Workflow instance ID, so any copy of the Worker can look up the row later.
 * The report starts queued, becomes running while its steps read and total the
 * sales, waits for an admin's approval, and is either published or refused.
 * The JSONB columns are written only by the idempotent save and publish steps,
 * and every query runs inside the tenant transaction with forced row-level
 * security, like every other business table.
 */

create table public.reports (
  org_id uuid not null,
  report_id uuid not null default gen_random_uuid(),
  user_id text not null
    check (length(trim(user_id)) > 0),
  report_year integer not null
    check (report_year between 2000 and 2100),
  status text not null default 'queued'
    check (status in (
      'queued',
      'running',
      'awaiting_approval',
      'published',
      'refused',
      'failed'
    )),
  current_step text not null default 'queued',
  refusal_reason text,
  approved_by text,
  published_at timestamptz,
  order_count integer not null default 0 check (order_count >= 0),
  line_count integer not null default 0 check (line_count >= 0),
  total_revenue numeric(14, 2) not null default 0 check (total_revenue >= 0),
  summary jsonb,
  monthly_totals jsonb,
  product_totals jsonb,
  customer_totals jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (org_id, report_id)
);

grant select, insert, update, delete on public.reports to stockroom_connector;
revoke truncate on public.reports from stockroom_connector;

do $$
begin
  execute format(
    'revoke truncate on public.reports from %I',
    current_user
  );
end
$$;

alter table public.reports enable row level security;
alter table public.reports force row level security;

create policy tenant_isolation on public.reports
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
