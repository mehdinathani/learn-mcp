import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { applyAuthSchema } from "../schema";
import worker from "../../src/index";
import { auth, mcpResource } from "../../src/auth";
import { forTenant } from "../../src/db";
import { tenantKey } from "../../src/tenant";

/**
 * The cross-tenant suite (step 7, instruction 7).
 *
 * Two companies are set up by hand: company A on the shared tier and company
 * B on the dedicated (enterprise) tier. Every test acts as company A and
 * tries to reach company B's rows: through the tools, through a query whose
 * WHERE clause was removed, through a guessed foreign id or name, and
 * through a token that claims company B. Every attempt must fail or show
 * only company A's data.
 */

const PROTOCOL_VERSION = "2026-07-28";

type JsonRpcReply = {
  result?: {
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    content?: { type: string; text?: string }[];
  };
  error?: { code: number; message: string };
};

type Account = { userId: string; orgId: string; token: string };

const RUN_ID = crypto.randomUUID();
const ORG_A = crypto.randomUUID();
const ORG_B = crypto.randomUUID();
const USER_A = `cross-a-${RUN_ID}@test.test`;
const USER_B = `cross-b-${RUN_ID}@test.test`;

type CompanyData = {
  tag: string;
  customer: string;
  email: string;
  category: string;
  product: string;
  orderNumber: string;
  price: number;
};

const COMPANY_A: CompanyData = {
  tag: "Cross A",
  customer: "Cross A Co",
  email: "cross-a@test.test",
  category: "Cross A Category",
  product: "Cross A Product",
  orderNumber: "CROSS-A-1",
  price: 40,
};

const COMPANY_B: CompanyData = {
  tag: "Cross B",
  customer: "Cross B Co",
  email: "cross-b@test.test",
  category: "Cross B Category",
  product: "Cross B Product",
  orderNumber: "CROSS-B-1",
  price: 70,
};

let accountA: Account;
let accountB: Account;

async function fetchWorker(request: Request) {
  return worker.fetch(
    request as unknown as Parameters<typeof worker.fetch>[0],
    {} as Env,
    {} as ExecutionContext,
  );
}

async function mintToken(userId: string, orgId: string): Promise<string> {
  const context = await auth.$context;
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: userId,
        org: orgId,
        azp: "vitest",
        scope: "openid profile email",
        iss: context.baseURL,
        aud: mcpResource(),
      },
    },
  });
  return token;
}

/** The tenant context for an org: the shared Hyperdrive binding, or the dedicated one for the enterprise org. */
function tenantFor(orgId: string) {
  if (orgId === ORG_B) {
    return { orgId, databaseBinding: "HYPERDRIVE_ENTERPRISE" };
  }
  return { orgId, databaseBinding: "HYPERDRIVE" };
}

async function setupAuth(): Promise<void> {
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `insert into user (id, name, email, emailVerified, createdAt, updatedAt)
       values (?1, ?2, ?3, 0, ?4, ?4)`,
    )
      .bind(USER_A, "Cross A", COMPANY_A.email, now),
    env.AUTH_DB.prepare(
      `insert into user (id, name, email, emailVerified, createdAt, updatedAt)
       values (?1, ?2, ?3, 0, ?4, ?4)`,
    )
      .bind(USER_B, "Cross B", COMPANY_B.email, now),
    env.AUTH_DB.prepare(
      `insert into organization (id, name, slug, createdAt) values (?1, ?2, ?3, ?4)`,
    )
      .bind(ORG_A, COMPANY_A.tag, `cross-a-${RUN_ID.slice(0, 8)}`, now),
    env.AUTH_DB.prepare(
      `insert into organization (id, name, slug, createdAt) values (?1, ?2, ?3, ?4)`,
    )
      .bind(ORG_B, COMPANY_B.tag, `cross-b-${RUN_ID.slice(0, 8)}`, now),
    env.AUTH_DB.prepare(
      `insert into member (id, organizationId, userId, role, createdAt)
       values (?1, ?2, ?3, 'admin', ?4)`,
    )
      .bind(crypto.randomUUID(), ORG_A, USER_A, now),
    env.AUTH_DB.prepare(
      `insert into member (id, organizationId, userId, role, createdAt)
       values (?1, ?2, ?3, 'admin', ?4)`,
    )
      .bind(crypto.randomUUID(), ORG_B, USER_B, now),
    env.AUTH_DB.prepare(
      `insert into tenants (org_id, tier, database_binding, createdAt, updatedAt)
       values (?1, 'shared', 'HYPERDRIVE', ?2, ?2)`,
    )
      .bind(ORG_A, now),
    env.AUTH_DB.prepare(
      `insert into tenants (org_id, tier, database_binding, createdAt, updatedAt)
       values (?1, 'enterprise', 'HYPERDRIVE_ENTERPRISE', ?2, ?2)`,
    )
      .bind(ORG_B, now),
  ]);
}

async function seedCompany(orgId: string, company: CompanyData): Promise<void> {
  await forTenant(tenantFor(orgId), async (db) => {
    const customer = await db.query<{ customer_id: string }>(
      `insert into customers (org_id, name, email, city)
       values ($1, $2, $3, $4) returning customer_id`,
      [orgId, company.customer, company.email, "Karachi"],
    );
    const category = await db.query<{ category_id: string }>(
      `insert into categories (org_id, name) values ($1, $2) returning category_id`,
      [orgId, company.category],
    );
    const product = await db.query<{ product_id: string }>(
      `insert into products (org_id, name, category_id, list_price)
       values ($1, $2, $3, $4) returning product_id`,
      [orgId, company.product, category.rows[0]!.category_id, company.price],
    );
    const order = await db.query<{ order_id: string }>(
      `insert into orders (org_id, order_number, ordered_on, customer_id)
       values ($1, $2, $3, $4) returning order_id`,
      [orgId, company.orderNumber, "2026-01-05", customer.rows[0]!.customer_id],
    );
    await db.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       values ($1, $2, 1, $3, 1, $4)`,
      [orgId, order.rows[0]!.order_id, product.rows[0]!.product_id, company.price],
    );
    await db.query(
      `insert into staging.flat_sales (
          org_id, order_id, order_date, customer_name, customer_email,
          customer_city, product_name, category, quantity, unit_price
        ) values ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9)`,
      [
        orgId,
        company.orderNumber,
        "2026-01-05",
        company.customer,
        company.email,
        "Karachi",
        company.product,
        company.category,
        company.price,
      ],
    );
  });
}

async function removeCompany(orgId: string): Promise<void> {
  await forTenant(tenantFor(orgId), async (db) => {
    for (const table of [
      "staging.flat_sales",
      "order_items",
      "orders",
      "products",
      "categories",
      "customers",
      "company_settings",
    ]) {
      await db.query(`delete from ${table} where org_id = $1`, [orgId]);
    }
  });
  await env.SETTINGS_KV.delete(tenantKey({ orgId }, "settings"));
}

async function rpcRaw(
  method: string,
  params: Record<string, unknown>,
  token: string,
  name?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (name !== undefined) headers["mcp-name"] = name;

  const request = new Request("https://stockroom.test/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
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

  return fetchWorker(request);
}

async function rpc(
  method: string,
  params: Record<string, unknown>,
  token: string,
  name?: string,
): Promise<JsonRpcReply> {
  const response = await rpcRaw(method, params, token, name);
  expect(response.status).toBe(200);
  const body = await response.text();
  if (body.trimStart().startsWith("{")) return JSON.parse(body) as JsonRpcReply;
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  expect(dataLine, `no JSON or SSE data line in: ${body}`).toBeDefined();
  return JSON.parse(dataLine!.slice("data: ".length)) as JsonRpcReply;
}

function callTool(name: string, args: Record<string, unknown>, token: string) {
  return rpc("tools/call", { name, arguments: args }, token, name);
}

beforeAll(async () => {
  await applyAuthSchema(env.AUTH_DB);
  await setupAuth();
  await seedCompany(ORG_A, COMPANY_A);
  await seedCompany(ORG_B, COMPANY_B);
  accountA = { userId: USER_A, orgId: ORG_A, token: await mintToken(USER_A, ORG_A) };
  accountB = { userId: USER_B, orgId: ORG_B, token: await mintToken(USER_B, ORG_B) };
}, 120_000);

afterAll(async () => {
  await removeCompany(ORG_A).catch(() => {});
  await removeCompany(ORG_B).catch(() => {});
  await env.AUTH_DB.prepare("DELETE FROM tenants WHERE org_id IN (?1, ?2)").bind(ORG_A, ORG_B).run().catch(() => {});
  await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId IN (?1, ?2)").bind(ORG_A, ORG_B).run().catch(() => {});
  await env.AUTH_DB.prepare("DELETE FROM organization WHERE id IN (?1, ?2)").bind(ORG_A, ORG_B).run().catch(() => {});
  await env.AUTH_DB.prepare("DELETE FROM user WHERE id IN (?1, ?2)").bind(USER_A, USER_B).run().catch(() => {});
}, 60_000);

describe("cross-tenant suite: company A against company B", () => {
  it("company B sees its own data through its own token", async () => {
    const reply = await callTool("list_orders", {}, accountB.token);
    const data = reply.result?.structuredContent as unknown as {
      orders: { orderNumber: string }[];
    };
    expect(data.orders.map((order) => order.orderNumber)).toEqual([COMPANY_B.orderNumber]);
  });

  it("company A sees only its own order; company B's values are absent", async () => {
    const reply = await callTool("list_orders", {}, accountA.token);
    const text = JSON.stringify(reply);
    expect(text).toContain(COMPANY_A.orderNumber);
    expect(text).not.toContain(COMPANY_B.orderNumber);
    expect(text).not.toContain(COMPANY_B.customer);
    expect(text).not.toContain(COMPANY_B.product);
    expect(text).not.toContain(COMPANY_B.category);

    const data = reply.result?.structuredContent as unknown as {
      orders: { orderNumber: string }[];
      summary: { orders: number };
    };
    expect(data.summary.orders).toBe(1);
  });

  it("company A's list_orders with company B's customer filter returns no orders", async () => {
    const reply = await callTool("list_orders", { customer: COMPANY_B.customer }, accountA.token);
    const data = reply.result?.structuredContent as unknown as {
      orders: unknown[];
      summary: { orders: number };
    };
    expect(data.orders).toEqual([]);
    expect(data.summary.orders).toBe(0);
  });

  it("create_order with company B's customer is refused, and no order is created", async () => {
    const reply = await callTool(
      "create_order",
      { customer: COMPANY_B.customer, lines: [{ product: COMPANY_A.product, quantity: 1 }] },
      accountA.token,
    );
    expect(reply.result?.isError).toBe(true);

    // Company A's data is unchanged: the refused write created nothing.
    const count = await forTenant(tenantFor(ORG_A), async (db) => {
      const result = await db.query<{ n: number }>(
        `select count(*)::int as n from orders where org_id = $1`,
        [ORG_A],
      );
      return result.rows[0]!.n;
    });
    expect(count).toBe(1);
  });

  it("company A's settings are cached under its own KV key; company B's key does not exist", async () => {
    const first = await callTool("get_company_settings", {}, accountA.token);
    expect(first.result?.isError).toBeFalsy();
    const second = await callTool("get_company_settings", {}, accountA.token);
    expect(second.result?.structuredContent).toMatchObject({ source: "kv" });

    const keyA = tenantKey({ orgId: ORG_A }, "settings");
    const keyB = tenantKey({ orgId: ORG_B }, "settings");
    expect(await env.SETTINGS_KV.get(keyA, "json")).toBeTruthy();
    expect(await env.SETTINGS_KV.get(keyB, "json")).toBeNull();
  });

  it("a query with its WHERE clause removed still returns only company A's rows", async () => {
    const rows = await forTenant(tenantFor(ORG_A), async (db) => {
      const result = await db.query<{ org_id: string }>(`select org_id from orders`);
      return result.rows;
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.org_id).toBe(ORG_A);
  });

  it("company A's product filter and other read tools show none of company B's rows", async () => {
    const orders = await callTool("list_orders", { product: COMPANY_B.product }, accountA.token);
    expect(
      (orders.result?.structuredContent as unknown as { orders: unknown[] }).orders,
    ).toEqual([]);

    const question = await callTool(
      "answer_business_question",
      { question: "top_products", limit: 10 },
      accountA.token,
    );
    const questionText = JSON.stringify(question);
    expect(questionText).toContain(COMPANY_A.product);
    expect(questionText).not.toContain(COMPANY_B.product);

    const summary = await callTool(
      "get_sales_summary",
      { groupBy: "customer", limit: 10 },
      accountA.token,
    );
    const summaryText = JSON.stringify(summary);
    expect(summaryText).toContain(COMPANY_A.customer);
    expect(summaryText).not.toContain(COMPANY_B.customer);

    const mine = await callTool("list_my_companies", {}, accountA.token);
    const companies = (mine.result?.structuredContent as unknown as {
      companies: { orgId: string }[];
    }).companies;
    expect(companies.map((company) => company.orgId)).toEqual([ORG_A]);

    const members = await callTool("list_company_members", {}, accountA.token);
    const membersText = JSON.stringify(members);
    expect(membersText).toContain(COMPANY_A.email);
    expect(membersText).not.toContain(COMPANY_B.email);
  });

  it("updating company A's settings changes only company A", async () => {
    const updated = await callTool(
      "update_company_settings",
      { currency: "PKR" },
      accountA.token,
    );
    expect(updated.result?.isError).toBeFalsy();
    expect(
      (updated.result?.structuredContent as unknown as { settings: { currency: string } })
        .settings.currency,
    ).toBe("PKR");

    const readBack = await callTool("get_company_settings", {}, accountA.token);
    expect(
      (readBack.result?.structuredContent as unknown as { settings: { currency: string } })
        .settings.currency,
    ).toBe("PKR");

    // Company B has no settings row of its own and its cache key is still empty.
    const rowsB = await forTenant(tenantFor(ORG_B), async (db) => {
      const result = await db.query<{ currency: string }>(
        `select currency from company_settings where org_id = $1`,
        [ORG_B],
      );
      return result.rows;
    });
    expect(rowsB).toEqual([]);
    expect(await env.SETTINGS_KV.get(tenantKey({ orgId: ORG_B }, "settings"), "json")).toBeNull();
  });

  it("a token that claims company B is refused for a user who is not a member of B", async () => {
    // The user id is company A's user, but the token claims company B: the
    // tenant resolver must refuse the request before any tool runs.
    const wrongToken = await mintToken(USER_A, ORG_B);
    const response = await rpcRaw(
      "tools/call",
      { name: "list_orders", arguments: {} },
      wrongToken,
      "list_orders",
    );
    expect(response.status).toBe(403);
    const text = await response.text();
    expect(text).toContain("not a member");
  });

  it("after removing company A's membership, the existing token is refused", async () => {
    await env.AUTH_DB.prepare(
      "delete from member where userId = ?1 and organizationId = ?2",
    )
      .bind(USER_A, ORG_A)
      .run();

    const response = await rpcRaw(
      "tools/call",
      { name: "list_orders", arguments: {} },
      accountA.token,
      "list_orders",
    );
    expect(response.status).toBe(403);
    const text = await response.text();
    expect(text).toContain("not a member");
  });
});
