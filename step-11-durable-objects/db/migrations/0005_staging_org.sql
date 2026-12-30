/**
 * The flat spreadsheet gets a company too.
 *
 * The original sheet came from one company, so 0001 could not have known about
 * `org_id`. But once the flat table is what a tool reads, it is a business table
 * like any other: if it had no company, `compare_designs` would report numbers
 * that were never the caller's. Adding `org_id` here keeps one rule: every row a
 * tool can read belongs to exactly one company, and every query says which.
 *
 * `staging.lines_1nf` deliberately does not get one. It exists only between 0002
 * and 0004, to hold the data while it moves into the normalised tables, and no
 * tool ever reads it.
 */

alter table staging.flat_sales
  add column org_id uuid not null default '00000000-0000-4000-8000-000000000001'::uuid;

-- The default existed only to fill the rows that were already there. New rows
-- must say which company they belong to, so a copy can never forget it.
alter table staging.flat_sales
  alter column org_id drop default;

create index flat_sales_org_idx on staging.flat_sales (org_id);

comment on column staging.flat_sales.org_id is
  'The company whose sheet this is. The demo company''s rows arrive with 0001; a seed copies them per real company.';
