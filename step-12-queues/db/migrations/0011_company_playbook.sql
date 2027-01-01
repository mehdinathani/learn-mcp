/**
 * Company playbook settings for step 10: each company's monthly sales target,
 * product terms and sign-off steps. They share the company_settings row, so
 * they inherit the same forced row-level security and tenant-scoped access.
 *
 * Lengths are bounded in the table as well as in the MCP tool, because the
 * values are rendered into a skill the client asks the user to trust. The
 * defaults mean every company has a valid (mostly empty) playbook right away.
 */

alter table public.company_settings
  add column monthly_sales_target numeric(12, 2) not null default 0
    check (monthly_sales_target >= 0),
  add column product_terms text not null default ''
    check (char_length(product_terms) <= 1000),
  add column sign_off_steps text not null default ''
    check (char_length(sign_off_steps) <= 1000);
