/**
 * Closes the gaps that row-level security does not cover by itself
 * (book lesson 19.10).
 *
 * 1. TRUNCATE ignores row-level security, so neither the owner role nor the
 *    connector may hold it on a business table. The owner is found from
 *    `current_user` rather than hard-coded, so this works on any Neon branch.
 *
 * 2. Functions are executable by PUBLIC by default, and a SECURITY DEFINER
 *    function runs as its owner, skipping our policies. Revoke EXECUTE from
 *    PUBLIC and the connector in the two business schemas, and make that the
 *    default for functions added later.
 *
 * 3. Tables, views and materialized views created later should not silently
 *    inherit the connector's grants: a view created without `security_invoker`
 *    would run as its owner and skip row-level security. Remove the default
 *    grants so any new object must be granted on purpose, and only after it is
 *    known to be safe. The six business tables keep the explicit grants from
 *    migration 0006.
 */

do $$
begin
  execute format(
    'revoke truncate on public.customers, public.categories, public.products, ' ||
    'public.orders, public.order_items, staging.flat_sales from %I',
    current_user
  );
end
$$;

revoke truncate on
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales
from stockroom_connector;

revoke execute on all functions in schema public from public;
revoke execute on all functions in schema public from stockroom_connector;
revoke execute on all functions in schema staging from public;
revoke execute on all functions in schema staging from stockroom_connector;

alter default privileges in schema public revoke execute on functions from public;
alter default privileges in schema public revoke execute on functions from stockroom_connector;
alter default privileges in schema staging revoke execute on functions from public;
alter default privileges in schema staging revoke execute on functions from stockroom_connector;

alter default privileges in schema public
  revoke select, insert, update, delete on tables from stockroom_connector;
alter default privileges in schema staging
  revoke select, insert, update, delete on tables from stockroom_connector;
