/**
 * Third normal form: no non-key column may depend on another non-key column,
 * so every fact is stored once, in the table for the thing it describes.
 *
 * What breaks it: `products.category` is a category NAME, and a category's own
 * facts depend on the category, not on the product. Renaming "Paper" to
 * "Paper & Print" would have to touch every product row, and one missed row
 * leaves two spellings of one category behind.
 *
 * The fix: `categories` owns the name, and `products` points at it by key.
 *
 * The one deliberate exception is `order_items.unit_price`. It looks like the
 * same mistake (the price is also on `products`), but it is not: it records the
 * price the customer actually paid. If the catalogue price changes next month,
 * last month's invoices must not change with it, so the sale keeps its own copy.
 * That is the difference between a duplicated fact and a historical one.
 */

create table categories (
  org_id uuid not null,
  category_id uuid not null default gen_random_uuid(),
  name text not null,
  primary key (org_id, category_id),
  constraint categories_name_unique unique (org_id, name),
  constraint categories_name_not_blank check (length(trim(name)) > 0)
);

insert into categories (org_id, name)
select distinct org_id, category from products;

alter table products add column category_id uuid;

update products
set category_id = categories.category_id
from categories
where categories.org_id = products.org_id
  and categories.name = products.category;

alter table products alter column category_id set not null;

alter table products
  add constraint products_category_fk foreign key (org_id, category_id)
  references categories (org_id, category_id);

-- The name is now stored once, in categories; the copy on products goes.
alter table products drop column category;

-- The price at the time of sale. Backfilled from the original line, not from
-- today's catalogue, so the history is what the customer actually paid.
alter table order_items add column unit_price numeric(10, 2);

update order_items
set unit_price = line.unit_price
from staging.lines_1nf as line
join orders as order_row
  on order_row.order_number = line.order_number
where order_items.order_id = order_row.order_id
  and order_items.org_id = order_row.org_id
  and order_items.line_no = line.line_no;

alter table order_items alter column unit_price set not null;

alter table order_items
  add constraint order_items_unit_price_check check (unit_price >= 0);

-- Reporting reads orders by date within one company, so give the planner that path.
create index orders_org_date_idx on orders (org_id, ordered_on);

comment on column order_items.unit_price is
  'Price actually charged on this line. Deliberately kept although products.list_price exists: history must not follow the catalogue.';
