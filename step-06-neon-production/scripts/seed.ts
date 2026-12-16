/**
 * Copies the demo company's sales data into a real company, so a signed-in
 * account sees something in the tools.
 *
 * Why a script and not a migration? A migration runs once, on every branch, and
 * must produce the same result everywhere. This seed depends on something the
 * database cannot know: the company id that step 4 created when you signed in.
 * That id is generated per D1 database (local and deployed are different), so it
 * has to be passed in at run time.
 *
 * Run it with your own company id:
 *
 *   npm run db:seed -- --org <company-uuid>
 *
 * Re-running is refused if that company already holds orders, because copying
 * twice would silently double the revenue. `--reset` deletes the company's rows
 * first and copies them again.
 *
 * Deleting is safe here because every delete is scoped to that one `org_id`, and
 * the deletes run in foreign-key order (items, then orders, then products,
 * categories and customers) inside a transaction that rolls back on any error.
 */

import pg from "pg";

const { Client } = pg;

/** The stand-in company that 0003 loaded the sample data into. */
const DEMO_ORG = "00000000-0000-4000-8000-000000000001";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not set. Run this through `npm run db:seed`.");
  }

  const org = argument("org");
  if (!org) {
    throw new Error("Missing --org. Find your company id first (see NOTES.md) and pass it.");
  }
  if (!UUID.test(org)) {
    throw new Error(`--org must be a UUID, not "${org}".`);
  }
  if (org === DEMO_ORG) {
    throw new Error("--org is the demo company itself; pass your own company's id.");
  }

  const reset = process.argv.includes("--reset");

  const client = new Client({ connectionString: url });
  // A dropped socket must be reported, not thrown as an unhandled rejection.
  client.on("error", (error) => console.error("database error:", error.message));

  await client.connect();

  try {
    await client.query("begin");

    const existing = await client.query<{ orders: string }>(
      "select count(*)::int as orders from orders where org_id = $1",
      [org],
    );

    if (Number(existing.rows[0]?.orders ?? 0) > 0 && !reset) {
      await client.query("rollback");
      console.log(
        `Company ${org} already holds ${existing.rows[0]?.orders} orders. ` +
          "Nothing was changed. Pass --reset to replace them.",
      );
      process.exitCode = 1;
      return;
    }

    // Foreign-key order: children first. Every statement names one org_id.
    await client.query("delete from staging.flat_sales where org_id = $1", [org]);
    await client.query("delete from order_items where org_id = $1", [org]);
    await client.query("delete from orders where org_id = $1", [org]);
    await client.query("delete from products where org_id = $1", [org]);
    await client.query("delete from categories where org_id = $1", [org]);
    await client.query("delete from customers where org_id = $1", [org]);

    // New rows get their own keys from the column defaults; each copy joins back
    // on the natural key the demo data already has (an email, a name, an order
    // number), because the generated uuids are new.
    const flat = await client.query(
      `insert into staging.flat_sales (
         org_id, order_id, order_date, customer_name, customer_email,
         customer_city, product_name, category, quantity, unit_price
       )
       select $1, order_id, order_date, customer_name, customer_email,
              customer_city, product_name, category, quantity, unit_price
       from staging.flat_sales where org_id = $2`,
      [org, DEMO_ORG],
    );

    const customers = await client.query(
      `insert into customers (org_id, name, email, city)
       select $1, name, email, city from customers where org_id = $2`,
      [org, DEMO_ORG],
    );

    const categories = await client.query(
      `insert into categories (org_id, name)
       select $1, name from categories where org_id = $2`,
      [org, DEMO_ORG],
    );

    const products = await client.query(
      `insert into products (org_id, name, category_id, list_price)
       select $1, product.name, copy_category.category_id, product.list_price
       from products as product
       join categories as demo_category
         on demo_category.org_id = product.org_id
        and demo_category.category_id = product.category_id
       join categories as copy_category
         on copy_category.org_id = $1
        and copy_category.name = demo_category.name
       where product.org_id = $2`,
      [org, DEMO_ORG],
    );

    const orders = await client.query(
      `insert into orders (org_id, order_number, ordered_on, customer_id)
       select $1, demo_order.order_number, demo_order.ordered_on, copy_customer.customer_id
       from orders as demo_order
       join customers as demo_customer
         on demo_customer.org_id = demo_order.org_id
        and demo_customer.customer_id = demo_order.customer_id
       join customers as copy_customer
         on copy_customer.org_id = $1
        and copy_customer.email = demo_customer.email
       where demo_order.org_id = $2`,
      [org, DEMO_ORG],
    );

    // unit_price comes from the sale, not from today's catalogue: the copy must
    // preserve what the customer was charged.
    const items = await client.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       select $1, copy_order.order_id, demo_item.line_no,
              copy_product.product_id, demo_item.quantity, demo_item.unit_price
       from order_items as demo_item
       join orders as demo_order
         on demo_order.org_id = demo_item.org_id
        and demo_order.order_id = demo_item.order_id
       join orders as copy_order
         on copy_order.org_id = $1
        and copy_order.order_number = demo_order.order_number
       join products as demo_product
         on demo_product.org_id = demo_item.org_id
        and demo_product.product_id = demo_item.product_id
       join products as copy_product
         on copy_product.org_id = $1
        and copy_product.name = demo_product.name
       where demo_item.org_id = $2`,
      [org, DEMO_ORG],
    );

    await client.query("commit");

    console.log(
      `Seeded company ${org}: ${flat.rowCount} spreadsheet rows, ` +
        `${customers.rowCount} customers, ${categories.rowCount} categories, ` +
        `${products.rowCount} products, ${orders.rowCount} orders, ${items.rowCount} order lines.`,
    );
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
