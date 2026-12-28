/**
 * The flat spreadsheet, as it arrives from Stockroom's customer.
 *
 * This migration is deliberately BAD design, and it stays that way: one row per
 * order line, with the customer's name, email and city repeated on every line
 * and the product's name, category and price repeated too. Migrations 0002 to
 * 0004 take it apart into 1NF, 2NF and 3NF, and the `compare_designs` tool runs
 * the same question against both designs so the difference is visible rather
 * than asserted.
 *
 * A year of sales is generated rather than pasted, so the file stays readable
 * and every database gets the same rows. The rows at the end are hand-written
 * because they are the lesson:
 * - one customer "moved", so their old city survives on older lines;
 * - one product cell holds two products, breaking first normal form;
 * - one customer exists only through a single order, so deleting that order
 *   deletes the customer too;
 * - one customer stopped buying in July, so "who has gone quiet" has an answer.
 */

create schema if not exists staging;

create table staging.flat_sales (
  order_id text not null,
  order_date date not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  product_name text not null,
  category text not null,
  quantity integer not null,
  unit_price numeric(10, 2) not null
);

comment on table staging.flat_sales is
  'The customer''s original spreadsheet. Kept unnormalized on purpose, so the anomalies stay demonstrable.';

insert into staging.flat_sales (
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category,
  quantity,
  unit_price
)
select
  format('ORD-%s', lpad(order_no::text, 4, '0')),
  -- 144 orders across the last twelve months: 1 December 2025 to late November
  -- 2026, roughly one every two and a half days. Fixed dates, not `now()`, so
  -- every database gets the same rows; the window ends in the past, because a
  -- sheet cannot hold orders that have not happened yet.
  date '2025-12-01' + (((order_no - 1) * 359) / 144) * interval '1 day',
  customer.name,
  customer.email,
  customer.city,
  product.name,
  product.category,
  1 + (order_no % 3),
  product.price
from generate_series(1, 144) as order_no
join (
  values
    (1, 'Rana Traders', 'rana@ranatraders.pk', 'Karachi'),
    (2, 'Bilal Hardware', 'bilal@bilalhardware.pk', 'Lahore'),
    (3, 'Sitara Stationers', 'sitara@sitarastationers.pk', 'Islamabad'),
    (4, 'Noor Office Supply', 'noor@nooroffice.pk', 'Faisalabad'),
    (5, 'Apex Distributors', 'apex@apexdistributors.pk', 'Multan'),
    (6, 'City Books', 'orders@citybooks.pk', 'Peshawar')
) as customer (id, name, email, city)
  on customer.id = 1 + (order_no % 6)
join (
  values
    (1, 'A4 paper ream', 'Paper', 850.00),
    (2, 'Ink cartridge black', 'Ink', 2400.00),
    (3, 'Ballpoint pen box', 'Stationery', 1200.00),
    (4, 'Stapler heavy duty', 'Stationery', 1750.00),
    (5, 'File folder pack', 'Storage', 640.00),
    (6, 'Whiteboard marker set', 'Ink', 980.00),
    (7, 'Shipping labels roll', 'Labels', 450.00),
    (8, 'Desk organiser', 'Storage', 2200.00)
) as product (id, name, category, price)
  on product.id = 1 + ((order_no * 7) % 8);

-- An update anomaly: Rana Traders moved from Karachi to Hyderabad, but the
-- older rows were never touched, so the same customer now has two cities. The
-- two Hyderabad rows are dated at the end of the year on purpose: 2NF keeps the
-- newest address, and the newest address is the correct one.
insert into staging.flat_sales values
  ('ORD-9001', '2026-11-24', 'Rana Traders', 'rana@ranatraders.pk', 'Hyderabad',
   'A4 paper ream', 'Paper', 4, 850.00),
  ('ORD-9002', '2026-11-28', 'Rana Traders', 'rana@ranatraders.pk', 'Hyderabad',
   'Ink cartridge black', 'Ink', 2, 2400.00);

-- A first-normal-form violation: two products in one cell, so the price and
-- quantity in that row cannot be attributed to either product.
insert into staging.flat_sales values
  ('ORD-9003', '2026-03-09', 'Sitara Stationers', 'sitara@sitarastationers.pk', 'Islamabad',
   'A4 paper ream, Ink cartridge black', 'Paper', 1, 850.00);

-- A delete anomaly: Metro Supplies exists only through this one order, so
-- deleting the order deletes the customer as well.
insert into staging.flat_sales values
  ('ORD-9004', '2026-11-02', 'Metro Supplies', 'accounts@metrosupplies.pk', 'Quetta',
   'File folder pack', 'Storage', 6, 640.00);

-- A customer who stopped buying: Harbour Supplies ordered three times, then
-- nothing after July. Without rows like this the sheet would look like a
-- business where every customer is still active, and the "who stopped ordering"
-- question would have nothing to answer.
insert into staging.flat_sales values
  ('ORD-9005', '2026-02-11', 'Harbour Supplies', 'harbour@harboursupplies.pk', 'Gwadar',
   'Shipping labels roll', 'Labels', 10, 450.00),
  ('ORD-9006', '2026-04-15', 'Harbour Supplies', 'harbour@harboursupplies.pk', 'Gwadar',
   'File folder pack', 'Storage', 5, 640.00),
  ('ORD-9007', '2026-07-02', 'Harbour Supplies', 'harbour@harboursupplies.pk', 'Gwadar',
   'A4 paper ream', 'Paper', 3, 850.00);
