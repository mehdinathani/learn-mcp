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
 * Since step 6 the tables force row-level security, and that applies to this
 * script too: it reads the demo company and writes the real one, and no single
 * setting can be both. So the script snapshots the demo rows into temporary
 * tables (which carry no policies) while the setting names the demo company,
 * then switches the setting to the real company and inserts from the snapshot.
 * It is the same discipline a tool follows, in two steps instead of one.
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

  const client = new Client({
    connectionString: url.replace(/sslmode=(require|prefer|verify-ca)\b/g, "sslmode=verify-full"),
  });
  // A dropped socket must be reported, not thrown as an unhandled rejection.
  client.on("error", (error) => console.error("database error:", error.message));

  await client.connect();

  try {
    await client.query("begin");

    const asCompany = (orgId: string) =>
      client.query("select set_config('app.tenant_id', $1, true)", [orgId]);

    await asCompany(org);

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

    // Snapshot the demo company. The setting is a constant here, not user input.
    await asCompany(DEMO_ORG);
    await client.query(
      `create temp table demo_customers on commit drop as
         select * from customers where org_id = '${DEMO_ORG}'`,
    );
    await client.query(
      `create temp table demo_categories on commit drop as
         select * from categories where org_id = '${DEMO_ORG}'`,
    );
    await client.query(
      `create temp table demo_products on commit drop as
         select * from products where org_id = '${DEMO_ORG}'`,
    );
    await client.query(
      `create temp table demo_orders on commit drop as
         select * from orders where org_id = '${DEMO_ORG}'`,
    );
    await client.query(
      `create temp table demo_order_items on commit drop as
         select * from order_items where org_id = '${DEMO_ORG}'`,
    );
    await client.query(
      `create temp table demo_flat on commit drop as
         select * from staging.flat_sales where org_id = '${DEMO_ORG}'`,
    );

    // From here every statement acts as the real company.
    await asCompany(org);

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
       from demo_flat`,
      [org],
    );

    const customers = await client.query(
      `insert into customers (org_id, name, email, city)
       select $1, name, email, city from demo_customers`,
      [org],
    );

    const categories = await client.query(
      `insert into categories (org_id, name)
       select $1, name from demo_categories`,
      [org],
    );

    const products = await client.query(
      `insert into products (org_id, name, category_id, list_price, description)
       select $1, product.name, copy_category.category_id, product.list_price, product.description
       from demo_products as product
       join demo_categories as demo_category
         on demo_category.category_id = product.category_id
       join categories as copy_category
         on copy_category.org_id = $1
        and copy_category.name = demo_category.name`,
      [org],
    );

    const orders = await client.query(
      `insert into orders (org_id, order_number, ordered_on, customer_id)
       select $1, demo_order.order_number, demo_order.ordered_on, copy_customer.customer_id
       from demo_orders as demo_order
       join demo_customers as demo_customer
         on demo_customer.customer_id = demo_order.customer_id
       join customers as copy_customer
         on copy_customer.org_id = $1
        and copy_customer.email = demo_customer.email`,
      [org],
    );

    // unit_price comes from the sale, not from today's catalogue: the copy must
    // preserve what the customer was charged.
    const items = await client.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       select $1, copy_order.order_id, demo_item.line_no,
              copy_product.product_id, demo_item.quantity, demo_item.unit_price
       from demo_order_items as demo_item
       join demo_orders as demo_order
         on demo_order.order_id = demo_item.order_id
       join orders as copy_order
         on copy_order.org_id = $1
        and copy_order.order_number = demo_order.order_number
       join demo_products as demo_product
         on demo_product.product_id = demo_item.product_id
       join products as copy_product
         on copy_product.org_id = $1
        and copy_product.name = demo_product.name`,
      [org],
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
