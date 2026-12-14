/**
 * Second normal form: in a table with a composite key, every non-key column
 * must depend on the WHOLE key, not on part of it.
 *
 * What breaks it: in `staging.lines_1nf` the key is (order_number, line_no), yet
 * - `product_name` and `category` depend only on the product;
 * - `customer_name`, `customer_email` and `customer_city` depend only on the
 *   order.
 * A customer who changes city therefore leaves a trail of contradictions.
 *
 * The fix is one table per thing: `customers`, `products`, `orders` and
 * `order_items`. Each row carries `org_id` (the company from step 4), and every
 * key and foreign key includes it, so no row can ever point at another
 * company's row.
 *
 * Two anomalies are resolved here, deliberately:
 * - Rana Traders' two cities collapse to one. The most recent order wins,
 *   because a customer row can hold only one address; the older value was the
 *   error, not a second fact.
 * - Metro Supplies survives deleting its order, because the customer now exists
 *   independently of any sale.
 *
 * Still not 3NF: `products.category` is a name that depends on the category, not
 * on the product, so the same word is copied onto every product in it. That is
 * 0004's job.
 */

-- The sample data belongs to one stand-in company. Step 4 supplies the real
-- company ids at sign-in; this uuid never matches a real one.
create table customers (
  org_id uuid not null,
  customer_id uuid not null default gen_random_uuid(),
  name text not null,
  email text not null,
  city text not null,
  primary key (org_id, customer_id),
  constraint customers_email_unique unique (org_id, email),
  constraint customers_name_not_blank check (length(trim(name)) > 0)
);

create table products (
  org_id uuid not null,
  product_id uuid not null default gen_random_uuid(),
  name text not null,
  category text not null,
  list_price numeric(10, 2) not null check (list_price >= 0),
  primary key (org_id, product_id),
  constraint products_name_unique unique (org_id, name)
);

create table orders (
  org_id uuid not null,
  order_id uuid not null default gen_random_uuid(),
  order_number text not null,
  ordered_on date not null,
  customer_id uuid not null,
  primary key (org_id, order_id),
  constraint orders_number_unique unique (org_id, order_number),
  constraint orders_customer_fk foreign key (org_id, customer_id)
    references customers (org_id, customer_id)
);

create table order_items (
  org_id uuid not null,
  order_id uuid not null,
  line_no integer not null,
  product_id uuid not null,
  quantity integer not null check (quantity > 0),
  primary key (org_id, order_id, line_no),
  constraint order_items_order_fk foreign key (org_id, order_id)
    references orders (org_id, order_id) on delete cascade,
  constraint order_items_product_fk foreign key (org_id, product_id)
    references products (org_id, product_id)
);

-- Move the data across. `distinct on` keeps one row per customer, newest first,
-- which is how the two cities become one.
insert into customers (org_id, name, email, city)
select distinct on (customer_email)
  '00000000-0000-4000-8000-000000000001'::uuid,
  customer_name,
  customer_email,
  customer_city
from staging.lines_1nf
order by customer_email, ordered_on desc;

insert into products (org_id, name, category, list_price)
select
  '00000000-0000-4000-8000-000000000001'::uuid,
  product_name,
  category,
  max(unit_price)
from staging.lines_1nf
group by product_name, category;

insert into orders (org_id, order_number, ordered_on, customer_id)
select
  '00000000-0000-4000-8000-000000000001'::uuid,
  line.order_number,
  min(line.ordered_on),
  customer.customer_id
from staging.lines_1nf as line
join customers as customer
  on customer.email = line.customer_email
 and customer.org_id = '00000000-0000-4000-8000-000000000001'::uuid
group by line.order_number, customer.customer_id;

insert into order_items (org_id, order_id, line_no, product_id, quantity)
select
  '00000000-0000-4000-8000-000000000001'::uuid,
  orders.order_id,
  line.line_no,
  product.product_id,
  line.quantity
from staging.lines_1nf as line
join orders
  on orders.order_number = line.order_number
 and orders.org_id = '00000000-0000-4000-8000-000000000001'::uuid
join products as product
  on product.name = line.product_name
 and product.org_id = '00000000-0000-4000-8000-000000000001'::uuid;
