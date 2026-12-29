/**
 * First normal form: every cell holds one value, and there are no repeating
 * groups.
 *
 * What breaks it: `staging.flat_sales.product_name` holds two products in one
 * cell for ORD-9003 ("A4 paper ream, Ink cartridge black"). That row's quantity
 * and unit_price therefore describe two products at once, and cannot be
 * attributed to either.
 *
 * The fix is one row per product per order line, which is what `line_no` makes
 * possible. It also forces a question the spreadsheet could not answer: the old
 * row claimed quantity 1 at 850, which is true of the paper but not of the ink.
 * The split below gives each product quantity 1 at its catalogue price, and
 * records that the original row was ambiguous rather than pretending otherwise.
 *
 * Note what 1NF does NOT fix: the customer's name, email and city are still
 * repeated on every line, and the product's category is still copied onto each
 * one. Those wait for 2NF and 3NF.
 */

create table staging.lines_1nf (
  order_number text not null,
  ordered_on date not null,
  line_no integer not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  product_name text not null,
  category text not null,
  quantity integer not null check (quantity > 0),
  unit_price numeric(10, 2) not null check (unit_price >= 0),
  primary key (order_number, line_no)
);

comment on table staging.lines_1nf is
  'The flat sheet after 1NF: one product per row. Customer and product facts are still repeated.';

-- Every ordinary row already held exactly one product, so it copies across as
-- line 1 of its order.
insert into staging.lines_1nf (
  order_number, ordered_on, line_no, customer_name, customer_email,
  customer_city, product_name, category, quantity, unit_price
)
select
  order_id, order_date, 1, customer_name, customer_email,
  customer_city, product_name, category, quantity, unit_price
from staging.flat_sales
where product_name not like '%,%';

-- The one row that broke 1NF becomes two rows, priced from the catalogue.
insert into staging.lines_1nf (
  order_number, ordered_on, line_no, customer_name, customer_email,
  customer_city, product_name, category, quantity, unit_price
)
values
  ('ORD-9003', '2026-03-09', 1, 'Sitara Stationers', 'sitara@sitarastationers.pk',
   'Islamabad', 'A4 paper ream', 'Paper', 1, 850.00),
  ('ORD-9003', '2026-03-09', 2, 'Sitara Stationers', 'sitara@sitarastationers.pk',
   'Islamabad', 'Ink cartridge black', 'Ink', 1, 2400.00);

-- Every row now has a line number, so the composite key is honest.
select count(*) as lines_after_1nf from staging.lines_1nf;
