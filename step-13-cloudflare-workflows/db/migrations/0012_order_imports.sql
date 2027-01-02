/**
 * Background order imports for step 12.
 *
 * `imports` tracks one import started by one user in one company. `import_rows`
 * is the idempotency ledger for its rows: the primary key
 * `(org_id, import_id, row_no)` makes a repeated queue message find the same
 * row, and the status tells the consumer whether the row was already written.
 * Both tables carry `org_id` and use the same forced row-level security and
 * connector grants as every other business table.
 */

create table public.imports (
  org_id uuid not null,
  import_id uuid not null default gen_random_uuid(),
  user_id text not null
    check (length(trim(user_id)) > 0),
  row_count integer not null
    check (row_count between 1 and 200),
  status text not null default 'queued'
    check (status in ('queued', 'processing', 'completed', 'refused')),
  refusal_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (org_id, import_id)
);

create table public.import_rows (
  org_id uuid not null,
  import_id uuid not null,
  row_no integer not null
    check (row_no > 0),
  status text not null default 'pending'
    check (status in ('pending', 'done', 'failed')),
  reason text,
  updated_at timestamptz not null default now(),
  primary key (org_id, import_id, row_no),
  constraint import_rows_import_fk foreign key (org_id, import_id)
    references public.imports (org_id, import_id) on delete cascade
);

grant select, insert, update, delete on public.imports to stockroom_connector;
grant select, insert, update, delete on public.import_rows to stockroom_connector;
revoke truncate on public.imports from stockroom_connector;
revoke truncate on public.import_rows from stockroom_connector;

do $$
begin
  execute format(
    'revoke truncate on public.imports, public.import_rows from %I',
    current_user
  );
end
$$;

alter table public.imports enable row level security;
alter table public.imports force row level security;
alter table public.import_rows enable row level security;
alter table public.import_rows force row level security;

create policy tenant_isolation on public.imports
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create policy tenant_isolation on public.import_rows
  for all to public
  using (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
