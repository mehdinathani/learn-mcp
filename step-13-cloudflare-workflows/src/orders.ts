import type { PgClient } from "./db";
import { BUSINESS_QUESTIONS, runQuestion, type QueryResult } from "./sales";

/**
 * The step 5 server's list and summary tools stay read-only; this file adds the
 * production set: a paginated list, a summary with three groupings, and one
 * transactional write.
 *
 * Two rules shape every query here:
 *
 * 1. The company is a bound parameter (`$1`) from the verified token, and every
 *    statement names `org_id` in its WHERE clause. Row-level security backs
 *    that up, but it does not replace it: the query must still be right when it
 *    runs as a role that can see every row (book lesson 19.10).
 *
 * 2. Errors about a missing customer, product or order read the same whether
 *    the name belongs to another company or does not exist at all. Different
 *    wording would confirm that another company's row exists (lesson 19.10).
 */

export type OrderFilter = {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
};

export type OrderRow = {
  orderNumber: string;
  orderedOn: string;
  customer: string;
  city: string;
  lines: number;
  total: number;
};

export type OrderPage = {
  orders: OrderRow[];
  summary: { orders: number; revenue: number };
  page: { limit: number; returned: number; hasMore: boolean; nextCursor: string | null };
};

export type SalesSummaryGroup = "month" | "product" | "customer";

export type SalesSummary = {
  groupBy: SalesSummaryGroup;
  title: string;
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
};

export type NewOrderLine = { product: string; quantity: number };

export type CreatedOrder = {
  orderNumber: string;
  orderedOn: string;
  customer: string;
  city: string;
  lines: { lineNo: number; product: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
};

/** A refusal the model can explain to the user and try again from. */
export class OrderInputError extends Error {}

const MONEY = (expression: string) => `round(${expression}::numeric, 2)::float8`;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date, so "2026-02-31" is refused before Neon sees it. */
export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Escapes LIKE wildcards so a search for "50%" does not match every name. */
function containsPattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/**
 * A page cursor is the position of the last row returned: the date and order
 * number, which together are unique inside one company. It carries no data the
 * caller could not already see, and every page is checked against the caller's
 * own company again, so a cursor from another company simply points at rows
 * this caller cannot reach.
 */
export function encodeCursor(orderedOn: string, orderNumber: string): string {
  const json = JSON.stringify({ d: orderedOn, n: orderNumber });
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(cursor: string): { orderedOn: string; orderNumber: string } | null {
  try {
    const normalised = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalised + "=".repeat((4 - (normalised.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded)) as { d?: unknown; n?: unknown };
    if (typeof parsed.d !== "string" || typeof parsed.n !== "string") return null;
    if (!isIsoDate(parsed.d)) return null;
    if (parsed.n.length === 0 || parsed.n.length > 120) return null;
    return { orderedOn: parsed.d, orderNumber: parsed.n };
  } catch {
    return null;
  }
}

type FilterSql = { conditions: string; values: unknown[] };

function filterSql(orgId: string, filter: OrderFilter): FilterSql {
  const values: unknown[] = [
    orgId,
    filter.from ?? null,
    filter.to ?? null,
    filter.customer ? containsPattern(filter.customer) : null,
    filter.product ? containsPattern(filter.product) : null,
  ];

  const conditions = `
    o.org_id = $1
    and ($2::date is null or o.ordered_on >= $2::date)
    and ($3::date is null or o.ordered_on <= $3::date)
    and ($4::text is null or cu.name ilike '%' || $4 || '%' escape '\\')
    and ($5::text is null or exists (
      select 1
      from order_items as fi
      join products as fp on fp.org_id = fi.org_id and fp.product_id = fi.product_id
      where fi.org_id = o.org_id
        and fi.order_id = o.order_id
        and fp.name ilike '%' || $5 || '%' escape '\\'
    ))
  `;

  return { conditions, values };
}

/**
 * Lists one page of orders, newest first, with a summary of the whole filtered
 * set. The summary is computed without the cursor so moving to page two never
 * changes the totals.
 */
export async function listOrders(
  db: PgClient,
  orgId: string,
  filter: OrderFilter,
  limit: number,
  cursor: string | null,
): Promise<OrderPage> {
  let position: { orderedOn: string; orderNumber: string } | null = null;
  if (cursor !== null) {
    position = decodeCursor(cursor);
    if (position === null) {
      throw new OrderInputError(
        "That page cursor is not valid. Leave the cursor out to start from the newest order.",
      );
    }
  }

  const { conditions, values } = filterSql(orgId, filter);
  const pageValues = [...values, limit + 1, position?.orderedOn ?? null, position?.orderNumber ?? null];

  const [pageResult, summaryResult] = await Promise.all([
    db.query<{
      order_number: string;
      ordered_on: string;
      customer: string;
      city: string;
      lines: number;
      total: number;
    }>(
      `select
         o.order_number,
         o.ordered_on::text as ordered_on,
         cu.name as customer,
         cu.city,
         count(i.line_no)::int as lines,
         ${MONEY("sum(i.quantity * i.unit_price)")} as total
       from orders as o
       join customers as cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
       join order_items as i on i.org_id = o.org_id and i.order_id = o.order_id
       where ${conditions}
         and ($7::date is null or (o.ordered_on, o.order_number) < ($7::date, $8::text))
       group by o.order_number, o.ordered_on, cu.name, cu.city
       order by o.ordered_on desc, o.order_number desc
       limit $6`,
      pageValues,
    ),
    db.query<{ orders: number; revenue: number }>(
      `select
         count(distinct o.order_id)::int as orders,
         coalesce(${MONEY("sum(i.quantity * i.unit_price)")}, 0) as revenue
       from orders as o
       join customers as cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
       join order_items as i on i.org_id = o.org_id and i.order_id = o.order_id
       where ${conditions}`,
      values,
    ),
  ]);

  const fetched = pageResult.rows.map((row) => ({
    orderNumber: row.order_number,
    orderedOn: row.ordered_on,
    customer: row.customer,
    city: row.city,
    lines: row.lines,
    total: Number(row.total),
  }));

  const hasMore = fetched.length > limit;
  const orders = hasMore ? fetched.slice(0, limit) : fetched;
  const last = orders[orders.length - 1];

  return {
    orders,
    summary: {
      orders: Number(summaryResult.rows[0]?.orders ?? 0),
      revenue: Number(summaryResult.rows[0]?.revenue ?? 0),
    },
    page: {
      limit,
      returned: orders.length,
      hasMore,
      nextCursor: hasMore && last ? encodeCursor(last.orderedOn, last.orderNumber) : null,
    },
  };
}

const SUMMARY_QUESTIONS: Record<SalesSummaryGroup, "monthly_revenue" | "top_products" | "best_customers"> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
};

/**
 * Totals by month, product or customer. These are the step 5 questions, reused
 * rather than rewritten: the model can ask for a summary here without spending
 * tokens on the extra rows a ranked answer might bring, and the SQL stays in
 * one reviewed place.
 */
export async function getSalesSummary(
  db: PgClient,
  orgId: string,
  groupBy: SalesSummaryGroup,
  options: { limit: number; months: number },
): Promise<SalesSummary> {
  const question = SUMMARY_QUESTIONS[groupBy];
  const result: QueryResult = await runQuestion(db, question, orgId, options);

  return {
    groupBy,
    title: BUSINESS_QUESTIONS[question].title,
    columns: result.columns,
    rows: result.rows,
    rowCount: result.rows.length,
  };
}

export type OrderFormOptions = {
  customers: { name: string; city: string }[];
  products: { name: string; unitPrice: number }[];
};

/**
 * The choices an order form needs, read inside the caller's tenant transaction
 * with explicit `where org_id = $1` filters so the list stays scoped even if the
 * query runs as a role that bypasses row-level security. The form sends the
 * chosen names to create_order, which re-checks the same company on submit.
 */
export async function getOrderFormOptions(db: PgClient, orgId: string): Promise<OrderFormOptions> {
  const [customers, products] = await Promise.all([
    db.query<{ name: string; city: string }>(
      `select name, city
       from customers
       where org_id = $1
       order by name asc
       limit 200`,
      [orgId],
    ),
    db.query<{ name: string; unit_price: number }>(
      `select name, list_price::float8 as unit_price
       from products
       where org_id = $1
       order by name asc
       limit 200`,
      [orgId],
    ),
  ]);

  return {
    customers: customers.rows.map((row) => ({ name: row.name, city: row.city })),
    products: products.rows.map((row) => ({ name: row.name, unitPrice: Number(row.unit_price) })),
  };
}

/** One message for "not here", whether the row is missing or another company's. */
function notFound(kind: "Customer" | "Product", name: string): OrderInputError {
  return new OrderInputError(
    `${kind} "${name}" was not found in this company. Check the name and try again.`,
  );
}

/**
 * Creates one order and all its lines in one transaction, under `forTenant`,
 * so a failure on any line leaves neither an order header nor a half-written
 * order behind. The price comes from `products.list_price` inside the same
 * transaction, never from the model, and is copied into `unit_price` so later
 * price changes do not rewrite this sale.
 */
export async function createOrder(
  db: PgClient,
  orgId: string,
  input: {
    customer: string;
    orderNumber?: string;
    orderedOn?: string;
    lines: NewOrderLine[];
  },
): Promise<CreatedOrder> {
  const customerName = input.customer.trim();
  if (customerName === "") throw new OrderInputError("Customer name cannot be blank.");

  if (input.lines.length === 0) {
    throw new OrderInputError("An order needs at least one line.");
  }

  const seen = new Set<string>();
  for (const line of input.lines) {
    const name = line.product.trim();
    if (name === "") {
      throw new OrderInputError("Each order line needs a product name.");
    }
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw new OrderInputError(
        `Product "${name}" appears more than once. Combine the quantities into one line.`,
      );
    }
    seen.add(key);
  }

  const customers = await db.query<{ customer_id: string; name: string; city: string }>(
    `select customer_id, name, city
     from customers
     where org_id = $1 and lower(name) = lower($2)
     limit 2`,
    [orgId, customerName],
  );

  if (customers.rows.length === 0) throw notFound("Customer", customerName);
  if (customers.rows.length > 1) {
    throw new OrderInputError(
      `More than one customer is named "${customerName}". Ask an admin to make customer names unique.`,
    );
  }
  const customer = customers.rows[0]!;

  const resolvedLines: {
    productId: string;
    product: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }[] = [];

  for (const line of input.lines) {
    const productName = line.product.trim();
    const products = await db.query<{ product_id: string; name: string; list_price: string }>(
      `select product_id, name, list_price
       from products
       where org_id = $1 and lower(name) = lower($2)
       limit 1`,
      [orgId, productName],
    );

    const product = products.rows[0];
    if (!product) throw notFound("Product", productName);

    const unitPrice = Number(product.list_price);
    resolvedLines.push({
      productId: product.product_id,
      product: product.name,
      quantity: line.quantity,
      unitPrice,
      lineTotal: Math.round(unitPrice * line.quantity * 100) / 100,
    });
  }

  const orderedOn = input.orderedOn ?? new Date().toISOString().slice(0, 10);
  const orderNumber =
    input.orderNumber?.trim() ||
    `ORD-${orderedOn.replace(/-/g, "")}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;

  const order = await db.query<{ order_id: string; ordered_on: string }>(
    `insert into orders (org_id, order_number, ordered_on, customer_id)
     values ($1, $2, $3::date, $4)
     returning order_id, ordered_on::text as ordered_on`,
    [orgId, orderNumber, orderedOn, customer.customer_id],
  );

  const orderId = order.rows[0]!.order_id;
  const savedLines: CreatedOrder["lines"] = [];

  for (let index = 0; index < resolvedLines.length; index += 1) {
    const line = resolvedLines[index]!;
    const lineNo = index + 1;
    await db.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       values ($1, $2, $3, $4, $5, $6)`,
      [orgId, orderId, lineNo, line.productId, line.quantity, line.unitPrice],
    );
    savedLines.push({
      lineNo,
      product: line.product,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      lineTotal: line.lineTotal,
    });
  }

  const total = Math.round(savedLines.reduce((sum, line) => sum + line.lineTotal, 0) * 100) / 100;

  return {
    orderNumber: orderNumber,
    orderedOn: order.rows[0]!.ordered_on,
    customer: customer.name,
    city: customer.city,
    lines: savedLines,
    total,
  };
}
