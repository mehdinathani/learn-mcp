import type { PgClient } from "./db";

/**
 * The fixed SQL behind the tools.
 *
 * Every statement here was written and reviewed by a person, and every one of
 * them takes the company as `$1`. The model chooses a name from a list; it never
 * writes SQL. That is the whole point of this file: a tool over a database is a
 * menu, not an interpreter.
 *
 * Two habits matter more than the SQL itself:
 * - `where org_id = $1` appears on the first table of every query, not on the
 *   last, so no join can widen the result to another company's rows.
 * - money is summed as `numeric` and only turned into `float8` for display, so
 *   rounding happens once, at the end.
 */

type ParameterSet = "org" | "org,limit" | "org,months";

type Question = {
  title: string;
  /** Written for the model: when this question is the right one to run. */
  when: string;
  params: ParameterSet;
  sql: string;
};

const MONEY = (expression: string) => `round(${expression}::numeric, 2)::float8`;

export const BUSINESS_QUESTIONS = {
  monthly_revenue: {
    title: "Revenue by month",
    when: "the user asks how sales or revenue have gone over time, month by month, or whether business is growing",
    params: "org,months",
    sql: `
      select
        to_char(date_trunc('month', o.ordered_on), 'YYYY-MM') as month,
        ${MONEY("sum(i.quantity * i.unit_price)")} as revenue,
        count(distinct o.order_id)::int as orders
      from orders as o
      join order_items as i on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
      group by 1
      order by 1 desc
      limit $2
    `,
  },

  top_products: {
    title: "Products by revenue",
    when: "the user asks which products sell best, which bring in the most money, or how one product compares with another",
    params: "org,limit",
    sql: `
      select
        p.name as product,
        c.name as category,
        sum(i.quantity)::int as units,
        ${MONEY("sum(i.quantity * i.unit_price)")} as revenue
      from order_items as i
      join orders as o on o.org_id = i.org_id and o.order_id = i.order_id
      join products as p on p.org_id = i.org_id and p.product_id = i.product_id
      join categories as c on c.org_id = p.org_id and c.category_id = p.category_id
      where o.org_id = $1
      group by p.name, c.name
      order by revenue desc, product asc
      limit $2
    `,
  },

  units_sold_by_product: {
    title: "Products by units sold",
    when: "the user asks what sells in volume, which product moves fastest, or how many units were sold",
    params: "org,limit",
    sql: `
      select
        p.name as product,
        sum(i.quantity)::int as units,
        count(distinct o.order_id)::int as orders
      from order_items as i
      join orders as o on o.org_id = i.org_id and o.order_id = i.order_id
      join products as p on p.org_id = i.org_id and p.product_id = i.product_id
      where o.org_id = $1
      group by p.name
      order by units desc, product asc
      limit $2
    `,
  },

  best_customers: {
    title: "Customers by revenue",
    when: "the user asks who their best or biggest customers are, or which customer spends the most",
    params: "org,limit",
    sql: `
      select
        cu.name as customer,
        cu.city,
        count(distinct o.order_id)::int as orders,
        ${MONEY("sum(i.quantity * i.unit_price)")} as revenue
      from customers as cu
      join orders as o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
      join order_items as i on i.org_id = o.org_id and i.order_id = o.order_id
      where cu.org_id = $1
      group by cu.name, cu.city
      order by revenue desc, customer asc
      limit $2
    `,
  },

  revenue_by_category: {
    title: "Revenue by category",
    when: "the user asks which product categories earn the most, or wants a breakdown by category",
    params: "org,limit",
    sql: `
      select
        c.name as category,
        count(distinct o.order_id)::int as orders,
        sum(i.quantity)::int as units,
        ${MONEY("sum(i.quantity * i.unit_price)")} as revenue
      from order_items as i
      join orders as o on o.org_id = i.org_id and o.order_id = i.order_id
      join products as p on p.org_id = i.org_id and p.product_id = i.product_id
      join categories as c on c.org_id = p.org_id and c.category_id = p.category_id
      where o.org_id = $1
      group by c.name
      order by revenue desc, category asc
      limit $2
    `,
  },

  average_order_value: {
    title: "Average order value",
    when: "the user asks what an average order is worth, the average sale, or how many orders there are in total",
    params: "org",
    sql: `
      select
        ${MONEY("avg(per_order.total)")} as average_order_value,
        count(*)::int as orders,
        ${MONEY("sum(per_order.total)")} as revenue
      from (
        select o.order_id, sum(i.quantity * i.unit_price) as total
        from orders as o
        join order_items as i on i.org_id = o.org_id and i.order_id = o.order_id
        where o.org_id = $1
        group by o.order_id
      ) as per_order
    `,
  },

  repeat_customers: {
    title: "Customers who came back",
    when: "the user asks about loyalty, returning customers, or how many customers ordered more than once",
    params: "org,limit",
    sql: `
      select
        cu.name as customer,
        cu.city,
        count(distinct o.order_id)::int as orders,
        max(o.ordered_on)::text as last_order
      from customers as cu
      join orders as o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
      where cu.org_id = $1
      group by cu.name, cu.city
      having count(distinct o.order_id) > 1
      order by orders desc, customer asc
      limit $2
    `,
  },

  dormant_customers: {
    title: "Customers who stopped ordering",
    when: "the user asks who has not ordered recently, who has gone quiet, or which customers might need a call",
    params: "org,limit",
    sql: `
      with latest as (
        select max(ordered_on) as day from orders where org_id = $1
      )
      select
        cu.name as customer,
        cu.city,
        max(o.ordered_on)::text as last_order,
        (latest.day - max(o.ordered_on))::int as days_since_last_order
      from customers as cu
      join orders as o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
      cross join latest
      where cu.org_id = $1
      group by cu.name, cu.city, latest.day
      having (latest.day - max(o.ordered_on)) >= 90
      order by days_since_last_order desc, customer asc
      limit $2
    `,
  },

  sales_by_city: {
    title: "Revenue by city",
    when: "the user asks how sales differ by city or region, or where their customers are",
    params: "org,limit",
    sql: `
      select
        cu.city,
        count(distinct o.order_id)::int as orders,
        ${MONEY("sum(i.quantity * i.unit_price)")} as revenue
      from customers as cu
      join orders as o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
      join order_items as i on i.org_id = o.org_id and i.order_id = o.order_id
      where cu.org_id = $1
      group by cu.city
      order by revenue desc, cu.city asc
      limit $2
    `,
  },

  largest_orders: {
    title: "Largest orders",
    when: "the user asks about the biggest individual orders or sales, rather than totals",
    params: "org,limit",
    sql: `
      select
        o.order_number,
        o.ordered_on::text as ordered_on,
        cu.name as customer,
        count(i.line_no)::int as lines,
        ${MONEY("sum(i.quantity * i.unit_price)")} as total
      from orders as o
      join customers as cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      join order_items as i on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
      group by o.order_number, o.ordered_on, cu.name
      order by total desc, o.order_number asc
      limit $2
    `,
  },
} as const satisfies Record<string, Question>;

export type QuestionId = keyof typeof BUSINESS_QUESTIONS;

/** In the order the enum lists them: the compile-time key union, as values. */
export const QUESTION_IDS = Object.keys(BUSINESS_QUESTIONS) as QuestionId[];

export type QueryResult = {
  columns: string[];
  rows: Record<string, unknown>[];
};

/**
 * Runs one named question for one company.
 *
 * `limit` and `months` are capped by the tool's schema before they arrive here,
 * and they travel as bound parameters, so a bad number cannot become SQL.
 */
export async function runQuestion(
  db: PgClient,
  question: QuestionId,
  orgId: string,
  options: { limit: number; months: number },
): Promise<QueryResult> {
  const entry = BUSINESS_QUESTIONS[question];
  const values: unknown[] = [orgId];

  if (entry.params === "org,limit") values.push(options.limit);
  if (entry.params === "org,months") values.push(options.months);

  const result = await db.query(entry.sql, values);

  return {
    columns: result.fields.map((field) => field.name),
    rows: result.rows as Record<string, unknown>[],
  };
}

/* -------------------------------------------------------------------------
 * Comparing the two designs
 * ---------------------------------------------------------------------- */

/**
 * The flat spreadsheet has no company of its own in a real migration; it holds
 * one company's year of sales. This server keeps `org_id` on those rows anyway,
 * because a test or a demo seeds them per company, and a query that forgets the
 * company is exactly the bug this step is about.
 */
export const COMPARISONS = {
  total_revenue: {
    title: "Total revenue",
    key: null,
    flatSql: `
      select ${MONEY("sum(quantity * unit_price)")} as revenue,
             count(*)::int as rows
      from staging.flat_sales
      where org_id = $1
    `,
    normalizedSql: `
      select ${MONEY("sum(i.quantity * i.unit_price)")} as revenue,
             count(i.line_no)::int as rows
      from order_items as i
      join orders as o on o.org_id = i.org_id and o.order_id = i.order_id
      where o.org_id = $1
    `,
  },
  revenue_by_category: {
    title: "Revenue by category",
    key: "category",
    flatSql: `
      select category,
             ${MONEY("sum(quantity * unit_price)")} as revenue
      from staging.flat_sales
      where org_id = $1
      group by category
      order by category asc
    `,
    normalizedSql: `
      select c.name as category,
             ${MONEY("sum(i.quantity * i.unit_price)")} as revenue
      from order_items as i
      join orders as o on o.org_id = i.org_id and o.order_id = i.order_id
      join products as p on p.org_id = i.org_id and p.product_id = i.product_id
      join categories as c on c.org_id = p.org_id and c.category_id = p.category_id
      where o.org_id = $1
      group by c.name
      order by c.name asc
    `,
  },
  revenue_by_customer: {
    title: "Revenue by customer",
    key: "customer",
    flatSql: `
      select customer_name as customer,
             ${MONEY("sum(quantity * unit_price)")} as revenue
      from staging.flat_sales
      where org_id = $1
      group by customer_name
      order by customer_name asc
    `,
    normalizedSql: `
      select cu.name as customer,
             ${MONEY("sum(i.quantity * i.unit_price)")} as revenue
      from customers as cu
      join orders as o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
      join order_items as i on i.org_id = o.org_id and i.order_id = o.order_id
      where cu.org_id = $1
      group by cu.name
      order by cu.name asc
    `,
  },
} as const;

export type ComparisonId = keyof typeof COMPARISONS;

export const COMPARISON_IDS = Object.keys(COMPARISONS) as ComparisonId[];

export type Comparison = {
  question: ComparisonId;
  title: string;
  flat: Record<string, unknown>[];
  normalized: Record<string, unknown>[];
  differences: { key: string; flat: unknown; normalized: unknown; delta: number | null }[];
  anomalies: string[];
};

/**
 * Runs the same question twice, once against the flat spreadsheet and once
 * against the normalised tables, and names what the flat design got wrong.
 *
 * The anomalies are the three planted in migration 0001, read from the data
 * rather than asserted in prose, so the tool keeps telling the truth if the
 * sample data ever changes.
 */
export async function runComparison(
  db: PgClient,
  question: ComparisonId,
  orgId: string,
): Promise<Comparison> {
  const entry = COMPARISONS[question];

  const [flat, normalized, anomalies] = await Promise.all([
    db.query(entry.flatSql, [orgId]),
    db.query(entry.normalizedSql, [orgId]),
    findAnomalies(db, orgId),
  ]);

  return {
    question,
    title: entry.title,
    flat: flat.rows as Record<string, unknown>[],
    normalized: normalized.rows as Record<string, unknown>[],
    differences: diff(entry.key, flat.rows as Record<string, unknown>[], normalized.rows as Record<string, unknown>[]),
    anomalies: anomalies,
  };
}

function diff(
  key: string | null,
  flat: Record<string, unknown>[],
  normalized: Record<string, unknown>[],
): Comparison["differences"] {
  // Total revenue is a single row with no name to join on, so compare the one
  // number the two designs both report.
  if (key === null) {
    const flatValue = Number(flat[0]?.revenue ?? 0);
    const normalizedValue = Number(normalized[0]?.revenue ?? 0);
    return [
      {
        key: "revenue",
        flat: flatValue,
        normalized: normalizedValue,
        delta: Math.round((normalizedValue - flatValue) * 100) / 100,
      },
    ];
  }

  const byKey = (rows: Record<string, unknown>[]) =>
    new Map(rows.map((row) => [String(row[key]), Number(row.revenue ?? 0)]));

  const flatByKey = byKey(flat);
  const normalizedByKey = byKey(normalized);
  const keys = [...new Set([...flatByKey.keys(), ...normalizedByKey.keys()])].sort();

  return keys.map((name) => {
    const flatValue = flatByKey.get(name) ?? 0;
    const normalizedValue = normalizedByKey.get(name) ?? 0;

    return {
      key: name,
      flat: flatByKey.has(name) ? flatValue : null,
      normalized: normalizedByKey.has(name) ? normalizedValue : null,
      delta: Math.round((normalizedValue - flatValue) * 100) / 100,
    };
  });
}

/** Reads the three anomalies out of the flat table instead of describing them. */
async function findAnomalies(db: PgClient, orgId: string): Promise<string[]> {
  const [multiValue, movedCustomer, singleOrder] = await Promise.all([
    db.query<{ order_id: string; product_name: string }>(
      `select order_id, product_name
       from staging.flat_sales
       where org_id = $1 and product_name like '%,%'
       order by order_id`,
      [orgId],
    ),
    db.query<{ customer_name: string; cities: number }>(
      `select customer_name, count(distinct customer_city)::int as cities
       from staging.flat_sales
       where org_id = $1
       group by customer_name
       having count(distinct customer_city) > 1
       order by customer_name`,
      [orgId],
    ),
    db.query<{ customer_name: string }>(
      `select customer_name
       from staging.flat_sales
       where org_id = $1
       group by customer_name
       having count(*) = 1
       order by customer_name`,
      [orgId],
    ),
  ]);

  const anomalies: string[] = [];

  for (const row of multiValue.rows) {
    anomalies.push(
      `Order ${row.order_id} holds "${row.product_name}" in one cell, so that line's quantity ` +
        "and price cannot be attributed to either product. This is what first normal form forbids.",
    );
  }

  for (const row of movedCustomer.rows) {
    anomalies.push(
      `${row.customer_name} appears with ${row.cities} different cities in the same sheet, because ` +
        "the address is copied onto every order line. Updating it means finding every old row. This is the update anomaly.",
    );
  }

  for (const row of singleOrder.rows) {
    anomalies.push(
      `${row.customer_name} exists only through one order, so deleting that order deletes the customer. ` +
        "This is the delete anomaly.",
    );
  }

  return anomalies;
}

/* -------------------------------------------------------------------------
 * Rendering
 * ---------------------------------------------------------------------- */

/**
 * A compact markdown table for clients that show only the text part of a reply.
 * Values are stringified as they arrived, so the model reads the same numbers
 * the structured content carries.
 */
export function renderRows(columns: string[], rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "No rows matched.";

  const header = `| ${columns.join(" | ")} |`;
  const divider = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${columns.map((column) => String(row[column] ?? "")).join(" | ")} |`);

  return [header, divider, ...body].join("\n");
}
