import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { applyAuthSchema } from "./schema";
import worker from "../src/index";
import { auth, mcpResource } from "../src/auth";
import { forTenant } from "../src/db";

/**
 * These tests talk to the Worker the way a real client does: JSON-RPC over the
 * same /mcp endpoint, with no initialize handshake (the 2026-07-28 spec made
 * remote MCP servers stateless) and a real access token, because step 4 no
 * longer serves anonymous callers.
 *
 * The database is real Postgres, not a mock: a mock cannot catch a wrong join or
 * a missing `where org_id`. The tests write two small companies of their own
 * (with random ids) into the dev branch, assert that neither can see the other,
 * and delete them afterwards.
 */

const PROTOCOL_VERSION = "2026-07-28";

type JsonRpcReply = {
  result?: {
    content?: { type: string; text?: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: {
      name: string;
      description?: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      _meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
    }[];
    resources?: { uri: string; name?: string; mimeType?: string }[];
    contents?: { uri: string; mimeType?: string; text?: string }[];
  };
  error?: { code: number; message: string };
};

type SalesAnswer = {
  question: string;
  title: string;
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
};

type SchemaAnswer = {
  tables: {
    schema: string;
    table: string;
    columns: { name: string; type: string; nullable: boolean }[];
    constraints: { kind: string; definition: string }[];
  }[];
  count: number;
};

type ComparisonAnswer = {
  question: string;
  title: string;
  flat: Record<string, unknown>[];
  normalized: Record<string, unknown>[];
  differences: { key: string; flat: unknown; normalized: unknown; delta: number | null }[];
  anomalies: string[];
};

type Account = { userId: string; orgId: string; token: string };

/** What one company's data looks like, so the two fixtures stay easy to read. */
type Company = {
  customer: string;
  email: string;
  city: string;
  product: string;
  category: string;
  orderNumber: string;
  orderedOn: string;
  quantity: number;
  price: number;
};

const ALPHA: Company = {
  customer: "Alpha Only Traders",
  email: "alpha@alpha-only.test",
  city: "Karachi",
  product: "Alpha Widget",
  category: "Alpha Goods",
  orderNumber: "ORD-ALPHA-1",
  orderedOn: "2026-01-15",
  quantity: 2,
  price: 100,
};

const BETA: Company = {
  customer: "Beta Only Traders",
  email: "beta@beta-only.test",
  city: "Lahore",
  product: "Beta Widget",
  category: "Beta Goods",
  orderNumber: "ORD-BETA-1",
  orderedOn: "2026-01-20",
  quantity: 3,
  price: 50,
};

let alpha: Account;
let beta: Account;

async function fetchWorker(request: Request) {
  // workers-types expects the edge-only cf properties on a real request; a
  // request built inside a test cannot have them, so narrow it to what fetch takes.
  return worker.fetch(
    request as unknown as Parameters<typeof worker.fetch>[0],
    {} as Env,
    {} as ExecutionContext,
  );
}

/**
 * Signs up a person (which gives them a personal company) and returns an
 * access token bound to that company, exactly as the OAuth flow would.
 */
async function signUpAndGetToken(email: string, name: string): Promise<Account> {
  const signUp = await fetchWorker(
    new Request("http://localhost:5173/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:5173" },
      body: JSON.stringify({ email, password: "password123", name }),
    }),
  );
  expect(signUp.status).toBe(200);

  const { user } = (await signUp.json()) as { user: { id: string } };
  const membership = await env.AUTH_DB.prepare(
    "SELECT organizationId FROM member WHERE userId = ?1",
  )
    .bind(user.id)
    .first();
  expect(membership, "sign-up should attach a personal company").toBeTruthy();

  const orgId = (membership as { organizationId: string }).organizationId;
  const context = await auth.$context;
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: user.id,
        org: orgId,
        azp: "vitest",
        scope: "openid profile email",
        iss: context.baseURL,
        aud: mcpResource(),
      },
    },
  });

  return { userId: user.id, orgId, token };
}

/** One customer, one category, one product, one order and one line, for one company. */
async function seedCompany(account: Account, company: Company): Promise<void> {
  // forTenant opens the transaction and sets the company, so every insert below
  // passes the forced row-level policies exactly as a tool's write would.
  await forTenant(account.orgId, async (db) => {
    const customer = await db.query<{ customer_id: string }>(
      `insert into customers (org_id, name, email, city)
       values ($1, $2, $3, $4) returning customer_id`,
      [account.orgId, company.customer, company.email, company.city],
    );
    const category = await db.query<{ category_id: string }>(
      `insert into categories (org_id, name) values ($1, $2) returning category_id`,
      [account.orgId, company.category],
    );
    const product = await db.query<{ product_id: string }>(
      `insert into products (org_id, name, category_id, list_price)
       values ($1, $2, $3, $4) returning product_id`,
      [account.orgId, company.product, category.rows[0]!.category_id, company.price],
    );
    const order = await db.query<{ order_id: string }>(
      `insert into orders (org_id, order_number, ordered_on, customer_id)
       values ($1, $2, $3, $4) returning order_id`,
      [account.orgId, company.orderNumber, company.orderedOn, customer.rows[0]!.customer_id],
    );
    await db.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       values ($1, $2, 1, $3, $4, $5)`,
      [account.orgId, order.rows[0]!.order_id, product.rows[0]!.product_id, company.quantity, company.price],
    );
  });
}

/** Adds rows to the flat sheet, including the three anomalies the step plants. */
async function seedFlatSheet(account: Account): Promise<void> {
  await forTenant(account.orgId, async (db) => {
    const rows: [string, string, string, string, string, string, number, number][] = [
      // The same sale as the normalised fixture, so the two designs agree on it.
      ["ORD-ALPHA-1", "2026-01-15", "Alpha Only Traders", "alpha@alpha-only.test", "Karachi", "Alpha Widget", 2, 100],
      // The same customer with a second city: the update anomaly.
      ["ORD-ALPHA-2", "2026-02-10", "Alpha Only Traders", "alpha@alpha-only.test", "Lahore", "Alpha Widget", 1, 100],
      // Two products in one cell, and a customer who exists only through this order.
      ["ORD-ALPHA-3", "2026-03-05", "Comma Only Supplies", "comma@alpha-only.test", "Multan", "Alpha Widget, Beta Widget", 1, 100],
    ];

    for (const row of rows) {
      await db.query(
        `insert into staging.flat_sales (
           org_id, order_id, order_date, customer_name, customer_email,
           customer_city, product_name, category, quantity, unit_price
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [account.orgId, ...row.slice(0, 6), "Alpha Goods", row[6], row[7]],
      );
    }
  });
}

/** Leaves the dev branch exactly as it was found. */
async function removeCompany(orgId: string): Promise<void> {
  await forTenant(orgId, async (db) => {
    for (const table of [
      "staging.flat_sales",
      "order_items",
      "orders",
      "products",
      "categories",
      "customers",
    ]) {
      await db.query(`delete from ${table} where org_id = $1`, [orgId]);
    }
  });
}

beforeAll(async () => {
  // The migrations are shipped to Cloudflare, not run automatically against a
  // fresh local D1, so the test database needs the auth schema first.
  await applyAuthSchema(env.AUTH_DB);

  alpha = await signUpAndGetToken("alpha@test.test", "Alpha");
  beta = await signUpAndGetToken("beta@test.test", "Beta");

  // A clear failure beats a confusing one when the Neon branch has not been
  // migrated yet.
  try {
    await seedCompany(alpha, ALPHA);
    await seedCompany(beta, BETA);
    await seedFlatSheet(alpha);
  } catch (error) {
    throw new Error(
      "Could not write the test companies to Neon. Run `npm run db:migrate` against the " +
        `branch in .dev.vars first. Original error: ${(error as Error).message}`,
    );
  }
}, 60_000);

afterAll(async () => {
  await removeCompany(alpha.orgId).catch(() => {});
  await removeCompany(beta.orgId).catch(() => {});
}, 60_000);

async function rpc(
  method: string,
  params: Record<string, unknown>,
  id = 1,
  name?: string,
  token = alpha.token,
): Promise<JsonRpcReply> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    // The 2026-07-28 binding names the version and method in headers, and the
    // envelope's version and capabilities in params, so a proxy can reject
    // mismatched traffic before it reaches the server.
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (name !== undefined) headers["mcp-name"] = name;

  const request = new Request("https://stockroom.test/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  const response = await fetchWorker(request);
  const body = await response.text();
  expect(response.status, `${method} returned: ${body.slice(0, 400)}`).toBe(200);

  // A single reply may arrive as JSON or as one Server-Sent Event.
  if (body.trimStart().startsWith("{")) return JSON.parse(body) as JsonRpcReply;

  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  expect(dataLine, `no JSON or SSE data line in: ${body}`).toBeDefined();

  return JSON.parse(dataLine!.slice("data: ".length)) as JsonRpcReply;
}

function callTool(name: string, args: Record<string, unknown>, token = alpha.token) {
  return rpc("tools/call", { name, arguments: args }, 1, name, token);
}

describe("learn-mcp-step-13 sales data", () => {
  it("describes the normalised design from the database's own catalogue", async () => {
    const reply = await callTool("describe_schema", {});
    expect(reply.result?.isError).toBeFalsy();

    const answer = reply.result?.structuredContent as unknown as SchemaAnswer;
    const names = answer.tables.map((table) => `${table.schema}.${table.table}`).sort();

    expect(names).toEqual([
      "public.categories",
      "public.company_settings",
      "public.customers",
      "public.import_rows",
      "public.imports",
      "public.order_items",
      "public.orders",
      "public.policy_documents",
      "public.policy_passages",
      "public.products",
      "public.reports",
      "staging.flat_sales",
    ]);

    const customers = answer.tables.find((table) => table.table === "customers");
    const key = customers?.constraints.find((constraint) => constraint.kind === "primary key");
    // The company is part of the key, not a column beside it.
    expect(key?.definition).toContain("org_id");

    const items = answer.tables.find((table) => table.table === "order_items");
    expect(items?.constraints.filter((constraint) => constraint.kind === "foreign key").length).toBe(2);
    expect(items?.constraints.some((constraint) => constraint.kind === "check")).toBe(true);

    // Structure only: no customer's name reaches this tool.
    expect(JSON.stringify(answer)).not.toContain(ALPHA.customer);
  });

  it("answers a sales question with this company's numbers", async () => {
    const reply = await callTool("answer_business_question", { question: "best_customers" });
    expect(reply.result?.isError).toBeFalsy();

    const answer = reply.result?.structuredContent as unknown as SalesAnswer;
    expect(answer.question).toBe("best_customers");
    expect(answer.rows.length).toBeGreaterThanOrEqual(1);
    expect(answer.rows[0]?.customer).toBe(ALPHA.customer);
    expect(Number(answer.rows[0]?.revenue)).toBe(ALPHA.quantity * ALPHA.price);

    // The text part carries the same numbers, for clients that show only text.
    expect(reply.result?.content?.[0]?.text).toContain(ALPHA.customer);
  });

  it("keeps two companies apart in both directions", async () => {
    const alphaAnswer = (
      await callTool("answer_business_question", { question: "best_customers", limit: 25 })
    ).result?.structuredContent as unknown as SalesAnswer;

    const betaAnswer = (
      await callTool("answer_business_question", { question: "best_customers", limit: 25 }, beta.token)
    ).result?.structuredContent as unknown as SalesAnswer;

    expect(JSON.stringify(alphaAnswer)).toContain(ALPHA.customer);
    expect(JSON.stringify(alphaAnswer)).not.toContain(BETA.customer);

    expect(JSON.stringify(betaAnswer)).toContain(BETA.customer);
    expect(JSON.stringify(betaAnswer)).not.toContain(ALPHA.customer);

    // The demo company's 148 orders belong to neither of these accounts.
    expect(JSON.stringify(alphaAnswer)).not.toContain("Rana Traders");
    expect(JSON.stringify(betaAnswer)).not.toContain("Rana Traders");

    // Monthly revenue is scoped too, and reports only this company's month.
    const monthly = (
      await callTool("answer_business_question", { question: "monthly_revenue" }, beta.token)
    ).result?.structuredContent as unknown as SalesAnswer;

    expect(monthly.rows.map((row) => row.month)).toEqual(["2026-01"]);
    expect(Number(monthly.rows[0]?.revenue)).toBe(BETA.quantity * BETA.price);
  });

  it("compares the flat sheet with the normalised design and names the anomalies", async () => {
    const reply = await callTool("compare_designs", { question: "total_revenue" });
    expect(reply.result?.isError).toBeFalsy();

    const answer = reply.result?.structuredContent as unknown as ComparisonAnswer;

    // Flat: 200 + 100 + 100 = 400. Normalised: 200, the one sale that was
    // recorded properly. The difference is the flat sheet's own inconsistency.
    expect(Number(answer.flat[0]?.revenue)).toBe(400);
    expect(Number(answer.normalized[0]?.revenue)).toBe(ALPHA.quantity * ALPHA.price);
    expect(answer.differences[0]?.delta).toBe(-200);

    const anomalies = answer.anomalies.join("\n");
    expect(anomalies).toContain("Alpha Widget, Beta Widget");
    expect(anomalies).toContain("Comma Only Supplies");
    expect(anomalies).toContain("2 different cities");
  });

  it("answers with an error, not a crash, for a question that is not on the menu", async () => {
    const reply = await callTool("answer_business_question", { question: "drop_everything" });

    // The input schema refuses the call before any SQL runs, and the message
    // lists the questions that do exist.
    const refused = reply.error !== undefined || reply.result?.isError === true;
    expect(refused).toBe(true);
    expect(reply.result?.content?.[0]?.text ?? "").toContain("Invalid option");
    expect(reply.result?.content?.[0]?.text ?? "").toContain("monthly_revenue");
  });

  it("describes and annotates each tool, so the host can pick and permit it", async () => {
    const listed = await rpc("tools/list", {});
    const tools = listed.result?.tools ?? [];

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "compare_designs",
      "create_order",
      "describe_schema",
      "find_products",
      "get_company_settings",
      "get_import_status",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
    ]);

    for (const tool of tools) {
      // A description is a prompt: an empty one means the model has to guess.
      expect(tool.description, `${tool.name} has no description`).toBeTruthy();
      // Write tools say they write; none is destructive except removing a
      // member (which takes access away), clearing a draft (which discards an
      // unfinished order) and replacing a policy document (which deletes its
      // earlier passages).
      if (
        [
          "add_to_draft",
          "approve_report",
          "bulk_import_orders",
          "create_order",
          "start_sales_report",
          "submit_draft",
          "update_company_settings",
          "update_company_playbook",
          "invite_member",
        ].includes(tool.name)
      ) {
        expect(tool.annotations?.readOnlyHint, `${tool.name} should not be read-only`).toBe(false);
        expect(tool.annotations?.destructiveHint, `${tool.name} should not be destructive`).toBe(false);
      } else if (["remove_member", "clear_draft", "add_policy_document"].includes(tool.name)) {
        expect(tool.annotations?.readOnlyHint).toBe(false);
        expect(tool.annotations?.destructiveHint).toBe(true);
      } else {
        expect(tool.annotations?.readOnlyHint, `${tool.name} should be read-only`).toBe(true);
      }
    }

    // The ten questions are listed in the schema, so the model chooses instead
    // of inventing a name.
    const questionTool = tools.find((tool) => tool.name === "answer_business_question");
    expect(questionTool?.description).toContain("fixed query");

    // Search tools treat their descriptions as prompts: they tell the model to
    // cite what it uses and to report an abstention plainly.
    const policyTool = tools.find((tool) => tool.name === "search_sales_policy");
    expect(policyTool?.description).toContain("cite the document and line");
    expect(policyTool?.description).toContain("abstained");
    const productsTool = tools.find((tool) => tool.name === "find_products");
    expect(productsTool?.description).toContain("description for each product you use");
    expect(productsTool?.description).toContain("abstained");
  });

  it("still lists the company's members, and still refuses an anonymous caller", async () => {
    const members = await callTool("list_company_members", {});
    const answer = members.result?.structuredContent as unknown as {
      members: { email: string }[];
      count: number;
    };

    expect(answer.count).toBe(1);
    expect(answer.members[0]?.email).toBe("alpha@test.test");

    const anonymous = await fetchWorker(
      new Request("https://stockroom.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );

    expect(anonymous.status).toBe(401);
  });

  it("creates an order from exact names, copying the catalogue price", async () => {
    const reply = await callTool("create_order", {
      customer: ALPHA.customer,
      orderNumber: "ORD-ALPHA-2",
      orderedOn: "2026-03-15",
      lines: [{ product: ALPHA.product, quantity: 2 }],
    });
    expect(reply.result?.isError).toBeFalsy();

    const created = reply.result?.structuredContent as unknown as {
      orderNumber: string;
      orderedOn: string;
      customer: string;
      lines: { lineNo: number; product: string; quantity: number; unitPrice: number; lineTotal: number }[];
      total: number;
    };
    expect(created.orderNumber).toBe("ORD-ALPHA-2");
    expect(created.orderedOn).toBe("2026-03-15");
    expect(created.customer).toBe(ALPHA.customer);
    expect(created.lines[0]?.unitPrice).toBe(ALPHA.price);
    expect(created.total).toBe(2 * ALPHA.price);
  });

  it("refuses invalid or foreign input with the same recoverable 'not found' message", async () => {
    const before = (
      await callTool("list_orders", { customer: ALPHA.customer }, alpha.token)
    ).result?.structuredContent as unknown as { summary: { orders: number } };

    const foreign = await callTool("create_order", {
      customer: BETA.customer,
      lines: [{ product: ALPHA.product, quantity: 1 }],
    });
    expect(foreign.result?.isError).toBe(true);
    expect(foreign.result?.content?.[0]?.text).toContain('Customer "Beta Only Traders" was not found');

    const missing = await callTool("create_order", {
      customer: "Nobody At All",
      lines: [{ product: ALPHA.product, quantity: 1 }],
    });
    expect(missing.result?.isError).toBe(true);
    // Same wording except for the name the caller gave: existence is not
    // revealed to a company that does not own the row.
    expect(missing.result?.content?.[0]?.text?.replace("Nobody At All", BETA.customer)).toBe(
      foreign.result?.content?.[0]?.text,
    );

    const duplicate = await callTool("create_order", {
      customer: ALPHA.customer,
      lines: [
        { product: ALPHA.product, quantity: 1 },
        { product: ALPHA.product, quantity: 2 },
      ],
    });
    expect(duplicate.result?.isError).toBe(true);
    expect(duplicate.result?.content?.[0]?.text).toContain("appears more than once");

    const invalidQuantity = await callTool("create_order", {
      customer: ALPHA.customer,
      lines: [{ product: ALPHA.product, quantity: 0 }],
    });
    expect(invalidQuantity.result?.isError === true || invalidQuantity.error !== undefined).toBe(true);

    const after = (
      await callTool("list_orders", { customer: ALPHA.customer }, alpha.token)
    ).result?.structuredContent as unknown as { summary: { orders: number } };
    expect(after.summary.orders).toBe(before.summary.orders);
  });

  it("pages through orders with a cursor and returns a summary of the filtered set", async () => {
    const second = await callTool("create_order", {
      customer: ALPHA.customer,
      orderNumber: "ORD-ALPHA-3",
      orderedOn: "2026-04-01",
      lines: [{ product: ALPHA.product, quantity: 1 }],
    });
    expect(second.result?.isError).toBeFalsy();

    type Page = {
      orders: { orderNumber: string; orderedOn: string; customer: string; total: number }[];
      summary: { orders: number; revenue: number };
      page: { returned: number; hasMore: boolean; nextCursor: string | null };
    };

    const first = (
      await callTool("list_orders", { customer: ALPHA.customer, limit: 2 }, alpha.token)
    ).result?.structuredContent as unknown as Page;

    expect(first.orders.map((order) => order.orderNumber)).toEqual(["ORD-ALPHA-3", "ORD-ALPHA-2"]);
    expect(first.page.hasMore).toBe(true);
    expect(first.page.nextCursor).toBeTruthy();
    expect(first.summary.orders).toBe(3);
    expect(first.summary.revenue).toBe(2 * ALPHA.price + 2 * ALPHA.price + ALPHA.price);

    const secondPage = (
      await callTool(
        "list_orders",
        { customer: ALPHA.customer, limit: 2, cursor: first.page.nextCursor },
        alpha.token,
      )
    ).result?.structuredContent as unknown as Page;

    expect(secondPage.orders.map((order) => order.orderNumber)).toEqual(["ORD-ALPHA-1"]);
    expect(secondPage.page.hasMore).toBe(false);
    expect(secondPage.page.nextCursor).toBeNull();
    // The summary is the filtered set, not the page.
    expect(secondPage.summary.orders).toBe(3);

    // Beta's orders never appear in Alpha's list, and filters narrow the set.
    const betaPage = (
      await callTool("list_orders", { limit: 10 }, beta.token)
    ).result?.structuredContent as unknown as Page;
    expect(betaPage.orders.map((order) => order.orderNumber)).toEqual([BETA.orderNumber]);
    expect(JSON.stringify(betaPage)).not.toContain(ALPHA.customer);

    const productFilter = (
      await callTool("list_orders", { product: "Beta Widget" }, alpha.token)
    ).result?.structuredContent as unknown as Page;
    expect(productFilter.orders).toEqual([]);
    expect(productFilter.summary.orders).toBe(0);

    const badCursor = await callTool("list_orders", { cursor: "not-a-cursor" }, alpha.token);
    expect(badCursor.result?.isError).toBe(true);
    expect(badCursor.result?.content?.[0]?.text).toContain("cursor");
  });

  it("summarises sales by month, product or customer for this company only", async () => {
    type Summary = { groupBy: string; title: string; rows: Record<string, unknown>[]; rowCount: number };

    const byCustomer = (
      await callTool("get_sales_summary", { groupBy: "customer", limit: 5 }, alpha.token)
    ).result?.structuredContent as unknown as Summary;
    expect(byCustomer.groupBy).toBe("customer");
    expect(byCustomer.rows.map((row) => row.customer)).toEqual([ALPHA.customer]);
    expect(JSON.stringify(byCustomer)).not.toContain(BETA.customer);

    const byMonth = (
      await callTool("get_sales_summary", { groupBy: "month", limit: 12 }, alpha.token)
    ).result?.structuredContent as unknown as Summary;
    expect(byMonth.rows.map((row) => row.month)).toEqual(["2026-04", "2026-03", "2026-01"]);

    const byProduct = (
      await callTool("get_sales_summary", { groupBy: "product", limit: 5 }, beta.token)
    ).result?.structuredContent as unknown as Summary;
    expect(byProduct.rows.map((row) => row.product)).toEqual([BETA.product]);
  });

  it("links the three sales tools to self-contained MCP Apps widgets", async () => {
    const listed = await rpc("tools/list", {});
    const tools = listed.result?.tools ?? [];
    const expected: Record<string, string> = {
      list_orders: "ui://stockroom/orders-table.html",
      get_sales_summary: "ui://stockroom/sales-chart.html",
      open_order_form: "ui://stockroom/order-form.html",
    };

    for (const [name, uri] of Object.entries(expected)) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool?._meta?.ui?.resourceUri, `${name} should point at its widget`).toBe(uri);
    }

    const resources = await rpc("resources/list", {});
    const uris = (resources.result?.resources ?? []).map((entry) => entry.uri).sort();
    expect(uris).toEqual(Object.values(expected).sort());
    for (const entry of resources.result?.resources ?? []) {
      expect(entry.mimeType).toBe("text/html;profile=mcp-app");
    }

    for (const uri of Object.values(expected)) {
      const read = await rpc("resources/read", { uri }, 1, uri);
      expect(read.error, `${uri} should read as a resource`).toBeUndefined();
      const content = read.result?.contents?.[0];
      expect(content?.uri).toBe(uri);
      expect(content?.mimeType).toBe("text/html;profile=mcp-app");

      const html = content?.text ?? "";
      expect(html.trimStart().toLowerCase().startsWith("<!doctype html>")).toBe(true);
      expect(html).toContain('<div id="root"></div>');
      // The widget must not fetch a script or stylesheet from an external URL.
      expect(html).not.toMatch(/<script[^>]+\bsrc=/i);
      expect(html).not.toMatch(/<link[^>]+\bhref=/i);
      // Standard MCP Apps only: nothing client-specific.
      expect(html).not.toContain("window.openai");
    }
  });

  it("offers only this company's customers and products to the order form", async () => {
    type FormOptions = {
      customers: { name: string; city: string }[];
      products: { name: string; unitPrice: number }[];
    };

    const before = (
      await callTool("list_orders", { limit: 1 }, alpha.token)
    ).result?.structuredContent as unknown as { summary: { orders: number } };

    const alphaForm = await callTool("open_order_form", {}, alpha.token);
    expect(alphaForm.result?.isError).toBeFalsy();
    const alphaOptions = alphaForm.result?.structuredContent as unknown as FormOptions;

    expect(alphaOptions.customers.map((entry) => entry.name)).toEqual([ALPHA.customer]);
    expect(alphaOptions.products.map((entry) => entry.name)).toEqual([ALPHA.product]);
    expect(alphaOptions.products[0]?.unitPrice).toBe(ALPHA.price);
    expect(JSON.stringify(alphaOptions)).not.toContain(BETA.customer);
    expect(JSON.stringify(alphaOptions)).not.toContain(BETA.product);
    expect(alphaForm.result?.content?.[0]?.text).toContain(ALPHA.customer);

    const betaForm = await callTool("open_order_form", {}, beta.token);
    const betaOptions = betaForm.result?.structuredContent as unknown as FormOptions;
    expect(betaOptions.customers.map((entry) => entry.name)).toEqual([BETA.customer]);
    expect(betaOptions.products.map((entry) => entry.name)).toEqual([BETA.product]);
    expect(JSON.stringify(betaOptions)).not.toContain(ALPHA.customer);
    expect(JSON.stringify(betaOptions)).not.toContain(ALPHA.product);

    // Opening a form is read-only: it creates no order.
    const after = (
      await callTool("list_orders", { limit: 1 }, alpha.token)
    ).result?.structuredContent as unknown as { summary: { orders: number } };
    expect(after.summary.orders).toBe(before.summary.orders);
  });
});
