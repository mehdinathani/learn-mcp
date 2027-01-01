import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import pg from "pg";
import { applyAuthSchema } from "./schema";
import worker from "../src/index";
import { auth, mcpResource } from "../src/auth";
import { forTenant, type PgClient } from "../src/db";
import {
  COMPARISON_IDS,
  QUESTION_IDS,
  runComparison,
  runQuestion,
} from "../src/sales";
import {
  OrderInputError,
  createOrder,
  getSalesSummary,
  listOrders,
  type NewOrderLine,
} from "../src/orders";
import {
  TEST_EMBEDDING_MODEL,
  deterministicEmbedding,
  embeddingToSql,
} from "../src/embedding-core";
import { findProductsByDescription, searchPolicyPassages } from "../src/retrieval";

/**
 * The data matrix from book lesson 19.12, plus the query-hygiene check that
 * row-level security cannot replace (lesson 19.10).
 *
 * Every tool is exercised as company A against company B's rows: reads,
 * summaries, filters, cursors and one write. Then the same SQL is run as the
 * owner role, which has BYPASSRLS in Neon, and must return exactly what the
 * connector returns. If a query forgets its own `org_id` filter, the owner run
 * sees company B's rows and the two answers differ; the matrix alone cannot
 * catch that, because RLS hides those rows first.
 */

const PROTOCOL_VERSION = "2026-07-28";

type JsonRpcReply = {
  result?: {
    content?: { type: string; text?: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: { name: string; description?: string; annotations?: Record<string, unknown> }[];
  };
  error?: { code: number; message: string };
};

type Account = { userId: string; orgId: string; email: string; token: string };

type Company = {
  customer: string;
  email: string;
  city: string;
  category: string;
  product: string;
  description: string;
  policyRules: string[];
  orders: { orderNumber: string; orderedOn: string; quantity: number }[];
  price: number;
};

type Fixture = {
  account: Account;
  company: Company;
  customerId: string;
  categoryId: string;
  productId: string;
  policyDocumentId: string;
  orderIds: string[];
  importId: string;
};

const ALPHA: Company = {
  customer: "Matrix Alpha Co",
  email: "matrix-alpha@test.test",
  city: "Karachi",
  category: "Matrix Alpha Category",
  product: "Matrix Alpha Product",
  description: "Reusable insulated thermal flask that keeps drinks hot for hours.",
  policyRules: [
    "Sales staff may give a standard discount of up to 12% on any order.",
    "A discount above 12% needs approval from the Alpha sales manager.",
  ],
  orders: [
    { orderNumber: "MATRIX-A-2", orderedOn: "2026-02-01", quantity: 2 },
    { orderNumber: "MATRIX-A-1", orderedOn: "2026-01-05", quantity: 1 },
  ],
  price: 40,
};

const BETA: Company = {
  customer: "Matrix Beta Co",
  email: "matrix-beta@test.test",
  city: "Lahore",
  category: "Matrix Beta Category",
  product: "Matrix Beta Product",
  description: "Portable folding solar lamp for camping and emergencies.",
  policyRules: [
    "Sales staff may give a standard discount of up to 4% on any order.",
    "A discount above 4% needs approval from the Beta sales manager.",
  ],
  orders: [
    { orderNumber: "MATRIX-B-2", orderedOn: "2026-02-10", quantity: 3 },
    { orderNumber: "MATRIX-B-1", orderedOn: "2026-02-05", quantity: 1 },
  ],
  price: 70,
};

let alpha: Fixture;
let beta: Fixture;

async function fetchWorker(request: Request) {
  return worker.fetch(
    request as unknown as Parameters<typeof worker.fetch>[0],
    {} as Env,
    {} as ExecutionContext,
  );
}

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
  expect(membership).toBeTruthy();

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

  return { userId: user.id, orgId, email, token };
}

async function rpc(
  method: string,
  params: Record<string, unknown>,
  token: string,
  name?: string,
): Promise<JsonRpcReply> {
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

  const response = await fetchWorker(request);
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

async function seedCompany(account: Account, company: Company): Promise<Omit<Fixture, "account" | "company">> {
  return forTenant(account.orgId, async (db) => {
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
      `insert into products
         (org_id, name, category_id, list_price, description, description_embedding, description_embedding_model)
       values ($1, $2, $3, $4, $5, $6::vector, $7)
       returning product_id`,
      [
        account.orgId,
        company.product,
        category.rows[0]!.category_id,
        company.price,
        company.description,
        embeddingToSql(deterministicEmbedding(company.description)),
        TEST_EMBEDDING_MODEL,
      ],
    );

    const policy = await db.query<{ document_id: string }>(
      `insert into policy_documents (org_id, document_key, title)
       values ($1, 'discounts', 'Discounts policy')
       returning document_id`,
      [account.orgId],
    );
    const policyDocumentId = policy.rows[0]!.document_id;
    for (const [index, rule] of company.policyRules.entries()) {
      await db.query(
        `insert into policy_passages
           (org_id, document_id, line, content, embedding, embedding_model)
         values ($1, $2, $3, $4, $5::vector, $6)`,
        [
          account.orgId,
          policyDocumentId,
          index + 1,
          rule,
          embeddingToSql(deterministicEmbedding(rule)),
          TEST_EMBEDDING_MODEL,
        ],
      );
    }

    const orderIds: string[] = [];
    for (const [index, order] of company.orders.entries()) {
      const saved = await db.query<{ order_id: string }>(
        `insert into orders (org_id, order_number, ordered_on, customer_id)
         values ($1, $2, $3, $4) returning order_id`,
        [account.orgId, order.orderNumber, order.orderedOn, customer.rows[0]!.customer_id],
      );
      orderIds.push(saved.rows[0]!.order_id);
      await db.query(
        `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         values ($1, $2, 1, $3, $4, $5)`,
        [account.orgId, saved.rows[0]!.order_id, product.rows[0]!.product_id, order.quantity, company.price],
      );
      await db.query(
        `insert into staging.flat_sales (
           org_id, order_id, order_date, customer_name, customer_email,
           customer_city, product_name, category, quantity, unit_price
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          account.orgId,
          order.orderNumber,
          order.orderedOn,
          company.customer,
          company.email,
          company.city,
          company.product,
          company.category,
          order.quantity,
          company.price,
        ],
      );
      void index;
    }

    const importRecord = await db.query<{ import_id: string }>(
      `insert into imports (org_id, user_id, row_count, status)
       values ($1, $2, 1, 'queued') returning import_id`,
      [account.orgId, account.userId],
    );
    const importId = importRecord.rows[0]!.import_id;
    await db.query(
      `insert into import_rows (org_id, import_id, row_no, status)
       values ($1, $2, 2, 'pending')`,
      [account.orgId, importId],
    );

    return {
      customerId: customer.rows[0]!.customer_id,
      categoryId: category.rows[0]!.category_id,
      productId: product.rows[0]!.product_id,
      policyDocumentId,
      orderIds,
      importId,
    };
  });
}

async function removeCompany(orgId: string): Promise<void> {
  await forTenant(orgId, async (db) => {
    for (const table of [
      "staging.flat_sales",
      "import_rows",
      "imports",
      "order_items",
      "orders",
      "policy_passages",
      "policy_documents",
      "products",
      "categories",
      "customers",
    ]) {
      await db.query(`delete from ${table} where org_id = $1`, [orgId]);
    }
  });
}

beforeAll(async () => {
  await applyAuthSchema(env.AUTH_DB);
  const alphaAccount = await signUpAndGetToken(ALPHA.email, "Matrix Alpha");
  const betaAccount = await signUpAndGetToken(BETA.email, "Matrix Beta");

  alpha = { account: alphaAccount, company: ALPHA, ...(await seedCompany(alphaAccount, ALPHA)) };
  beta = { account: betaAccount, company: BETA, ...(await seedCompany(betaAccount, BETA)) };
}, 120_000);

afterAll(async () => {
  await removeCompany(alpha.account.orgId).catch(() => {});
  await removeCompany(beta.account.orgId).catch(() => {});
}, 60_000);

/** Fails when any of the other company's identifying values appears in a reply. */
function expectNoCompanyData(reply: JsonRpcReply, other: Company) {
  const text = JSON.stringify(reply);
  expect(text).not.toContain(other.customer);
  expect(text).not.toContain(other.email);
  expect(text).not.toContain(other.product);
  expect(text).not.toContain(other.category);
  for (const order of other.orders) expect(text).not.toContain(order.orderNumber);
}

const BUSINESS_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "public.imports",
  "public.import_rows",
  "public.policy_documents",
  "public.policy_passages",
  "staging.flat_sales",
] as const;

describe("catalog guards the connector cannot talk its way out of", () => {
  it("has no BYPASSRLS and no schema rights", async () => {
    const role = await forTenant(alpha.account.orgId, (db) =>
      db.query<{
        rolbypassrls: boolean;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
      }>(
        `select rolbypassrls, rolsuper, rolcreatedb, rolcreaterole
         from pg_roles where rolname = 'stockroom_connector'`,
      ),
    );

    expect(role.rows[0]).toEqual({
      rolbypassrls: false,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
    });
  });

  it("forces RLS on every business table, with a policy for all roles", async () => {
    const tables = await forTenant(alpha.account.orgId, (db) =>
      db.query<{
        name: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        policies: number;
      }>(
        `select n.nspname || '.' || c.relname as name,
                c.relrowsecurity,
                c.relforcerowsecurity,
                (select count(*)::int from pg_policies p
                 where p.schemaname = n.nspname and p.tablename = c.relname) as policies
         from pg_class as c
         join pg_namespace as n on n.oid = c.relnamespace
         where n.nspname in ('public', 'staging')
           and c.relkind = 'r'
           and n.nspname || '.' || c.relname = any($1::text[])
         order by 1`,
        [[...BUSINESS_TABLES]],
      ),
    );

    expect(tables.rows.map((row) => row.name)).toEqual([...BUSINESS_TABLES].sort());
    for (const table of tables.rows) {
      expect(table.relrowsecurity, `${table.name} should enable RLS`).toBe(true);
      expect(table.relforcerowsecurity, `${table.name} should force RLS`).toBe(true);
      expect(table.policies, `${table.name} should have one policy`).toBe(1);
    }
  });

  it("removes TRUNCATE and the catalog escape hatches from both roles", async () => {
    const tables = await forTenant(alpha.account.orgId, (db) =>
      db.query<{
        name: string;
        owner: string;
        owner_truncate: boolean;
        connector_truncate: boolean;
        connector_select: boolean;
      }>(
        `select n.nspname || '.' || c.relname as name,
                pg_get_userbyid(c.relowner) as owner,
                has_table_privilege(pg_get_userbyid(c.relowner), c.oid, 'TRUNCATE') as owner_truncate,
                has_table_privilege('stockroom_connector', c.oid, 'TRUNCATE') as connector_truncate,
                has_table_privilege('stockroom_connector', c.oid, 'SELECT') as connector_select
         from pg_class as c
         join pg_namespace as n on n.oid = c.relnamespace
         where n.nspname in ('public', 'staging')
           and c.relkind = 'r'
           and n.nspname || '.' || c.relname = any($1::text[])`,
        [[...BUSINESS_TABLES]],
      ),
    );

    for (const table of tables.rows) {
      expect(table.owner_truncate, `${table.name} owner can TRUNCATE`).toBe(false);
      expect(table.connector_truncate, `${table.name} connector can TRUNCATE`).toBe(false);
      expect(table.connector_select, `${table.name} connector should read`).toBe(true);
    }

    const other = await forTenant(alpha.account.orgId, (db) =>
      db.query<{
        lines_select: boolean;
        ledger_select: boolean;
        public_create: boolean;
        staging_create: boolean;
      }>(
        `select
           has_table_privilege('stockroom_connector', 'staging.lines_1nf', 'SELECT') as lines_select,
           has_table_privilege('stockroom_connector', 'public.schema_migrations', 'SELECT') as ledger_select,
           has_schema_privilege('stockroom_connector', 'public', 'CREATE') as public_create,
           has_schema_privilege('stockroom_connector', 'staging', 'CREATE') as staging_create`,
      ),
    );

    expect(other.rows[0]).toEqual({
      lines_select: false,
      ledger_select: false,
      public_create: false,
      staging_create: false,
    });
  });

  it("has no reachable SECURITY DEFINER function, unsafe view or materialized view", async () => {
    const functions = await forTenant(alpha.account.orgId, (db) =>
      db.query<{
        name: string;
        prosecdef: boolean;
        connector_exec: boolean;
        public_exec: boolean;
        extension_owned: boolean;
      }>(
        `select n.nspname || '.' || p.proname as name,
                p.prosecdef,
                has_function_privilege('stockroom_connector', p.oid, 'EXECUTE') as connector_exec,
                has_function_privilege('public', p.oid, 'EXECUTE') as public_exec,
                exists (
                  select 1 from pg_depend as d
                   where d.objid = p.oid and d.deptype = 'e'
                ) as extension_owned
         from pg_proc as p
         join pg_namespace as n on n.oid = p.pronamespace
         where n.nspname in ('public', 'staging')
         order by 1`,
      ),
    );

    for (const fn of functions.rows) {
      // pgvector's operators live in public and must stay executable for
      // vector search. They are the extension's trusted code, not ours, but
      // none of them may run as its owner.
      if (fn.extension_owned) {
        expect(fn.prosecdef, `${fn.name} is a SECURITY DEFINER extension function`).toBe(false);
        continue;
      }
      expect(fn.connector_exec, `${fn.name} is executable by the connector`).toBe(false);
      expect(fn.public_exec, `${fn.name} is executable by PUBLIC`).toBe(false);
    }

    const relations = await forTenant(alpha.account.orgId, (db) =>
      db.query<{
        name: string;
        relkind: string;
        reloptions: string[] | null;
        connector_select: boolean;
      }>(
        `select n.nspname || '.' || c.relname as name,
                c.relkind::text as relkind,
                c.reloptions,
                has_table_privilege('stockroom_connector', c.oid, 'SELECT') as connector_select
         from pg_class as c
         join pg_namespace as n on n.oid = c.relnamespace
         where n.nspname in ('public', 'staging')
           and c.relkind in ('v', 'm')
         order by 1`,
      ),
    );

    for (const relation of relations.rows) {
      if (relation.relkind === "m") {
        expect(relation.connector_select, `${relation.name} is a reachable materialized view`).toBe(false);
      } else if (relation.connector_select) {
        expect(
          relation.reloptions ?? [],
          `${relation.name} is a view without security_invoker`,
        ).toContain("security_invoker=true");
      }
    }
  });
});

describe("the data matrix: company A against company B's rows", () => {
  it("hides every table's rows and refuses every cross-company write", async () => {
    const inserts: Record<string, { sql: string; values: unknown[] }> = {
      "public.customers": {
        sql: `insert into customers (org_id, name, email, city) values ($1, 'Leak Customer', 'leak@beta.test', 'Lahore')`,
        values: [beta.account.orgId],
      },
      "public.categories": {
        sql: `insert into categories (org_id, name) values ($1, 'Leak Category')`,
        values: [beta.account.orgId],
      },
      "public.products": {
        sql: `insert into products (org_id, name, category_id, list_price) values ($1, 'Leak Product', $2, 10)`,
        values: [beta.account.orgId, beta.categoryId],
      },
      "public.orders": {
        sql: `insert into orders (org_id, order_number, ordered_on, customer_id) values ($1, 'LEAK-ORDER', '2026-02-15', $2)`,
        values: [beta.account.orgId, beta.customerId],
      },
      "public.order_items": {
        sql: `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
              values ($1, $2, 99, $3, 1, 10)`,
        values: [beta.account.orgId, beta.orderIds[0], beta.productId],
      },
      "public.imports": {
        sql: `insert into imports (org_id, import_id, user_id, row_count, status)
              values ($1, $2, 'leak-user', 1, 'queued')`,
        values: [beta.account.orgId, crypto.randomUUID()],
      },
      "public.import_rows": {
        sql: `insert into import_rows (org_id, import_id, row_no, status)
              values ($1, $2, 99, 'pending')`,
        values: [beta.account.orgId, beta.importId],
      },
      "public.policy_documents": {
        sql: `insert into policy_documents (org_id, document_key, title)
              values ($1, 'leak-doc', 'Leak Document')`,
        values: [beta.account.orgId],
      },
      "public.policy_passages": {
        sql: `insert into policy_passages
                (org_id, document_id, line, content, embedding, embedding_model)
              values ($1, $2, 99, 'Leak rule', $3::vector, $4)`,
        values: [
          beta.account.orgId,
          beta.policyDocumentId,
          embeddingToSql(deterministicEmbedding("Leak rule")),
          TEST_EMBEDDING_MODEL,
        ],
      },
      "staging.flat_sales": {
        sql: `insert into staging.flat_sales (
                org_id, order_id, order_date, customer_name, customer_email,
                customer_city, product_name, category, quantity, unit_price
              ) values ($1, 'LEAK-FLAT', '2026-02-15', 'Leak Customer', 'leak@beta.test',
                        'Lahore', 'Leak Product', 'Leak Category', 1, 10)`,
        values: [beta.account.orgId],
      },
    };

    for (const table of BUSINESS_TABLES) {
      // One connection per table keeps the suite quick against real Neon:
      // the refused insert runs inside a savepoint so the transaction can
      // continue after the expected 42501.
      await forTenant(alpha.account.orgId, async (db) => {
        const count = await db.query<{ n: number }>(
          `select count(*)::int as n from ${table} where org_id = $1`,
          [beta.account.orgId],
        );
        expect(count.rows[0]?.n, `${table} leaked another company's rows`).toBe(0);

        const deleted = await db.query(`delete from ${table} where org_id = $1`, [
          beta.account.orgId,
        ]);
        expect(deleted.rowCount, `${table} let another company delete rows`).toBe(0);

        const insert = inserts[table]!;
        await db.query("savepoint cross_company_write");
        let failure: unknown;
        try {
          await db.query(insert.sql, insert.values);
        } catch (error) {
          failure = error;
        }
        await db.query("rollback to savepoint cross_company_write");
        expect(failure, `${table} accepted a write for another company`).toMatchObject({
          code: "42501",
        });
      });
    }

    // A row may not point at another company's row either: the composite
    // foreign key includes org_id, so this fails even though both ids are real.
    await expect(
      forTenant(alpha.account.orgId, (db) =>
        db.query(
          `insert into orders (org_id, order_number, ordered_on, customer_id)
           values ($1, 'CROSS-COMPANY-FK', '2026-02-15', $2)`,
          [alpha.account.orgId, beta.customerId],
        ),
      ),
    ).rejects.toMatchObject({ code: "23503" });
  }, 240_000);

  it("runs every read tool as company A without a trace of company B", async () => {
    for (const question of QUESTION_IDS) {
      const reply = await callTool("answer_business_question", { question, limit: 25 }, alpha.account.token);
      expect(reply.result?.isError, `${question} failed`).toBeFalsy();
      expectNoCompanyData(reply, BETA);
    }

    for (const question of COMPARISON_IDS) {
      const reply = await callTool("compare_designs", { question }, alpha.account.token);
      expect(reply.result?.isError, `${question} failed`).toBeFalsy();
      expectNoCompanyData(reply, BETA);
    }

    for (const groupBy of ["month", "product", "customer"] as const) {
      const reply = await callTool("get_sales_summary", { groupBy, limit: 25 }, alpha.account.token);
      expect(reply.result?.isError, `${groupBy} summary failed`).toBeFalsy();
      expectNoCompanyData(reply, BETA);
    }

    const schema = await callTool("describe_schema", {}, alpha.account.token);
    expect(schema.result?.isError).toBeFalsy();
    expect(JSON.stringify(schema)).not.toContain(BETA.customer);

    const members = await callTool("list_company_members", {}, alpha.account.token);
    const memberEmails = (members.result?.structuredContent as unknown as { members: { email: string }[] })
      .members.map((member) => member.email);
    expect(memberEmails).toContain(ALPHA.email);
    expect(memberEmails).not.toContain(BETA.email);
  }, 240_000);

  it("searches each company's policies and product descriptions without crossing companies", async () => {
    type PolicyReply = {
      abstained: boolean;
      passages: { document: string; line: number; content: string; similarity: number }[];
      message: string;
    };
    type ProductReply = {
      abstained: boolean;
      products: { product: string; description: string; similarity: number }[];
      message: string;
    };

    const question = "What standard discount can sales staff give?";

    const alphaReply = await callTool("search_sales_policy", { question }, alpha.account.token);
    expect(alphaReply.result?.isError).toBeFalsy();
    const alphaPolicy = alphaReply.result?.structuredContent as unknown as PolicyReply;
    expect(alphaPolicy.abstained).toBe(false);
    expect(alphaPolicy.passages.length).toBeGreaterThan(0);
    expect(alphaPolicy.passages.length).toBeLessThanOrEqual(3);
    expect(alphaPolicy.passages[0]?.document).toBe("discounts");
    expect(alphaPolicy.passages[0]?.line).toBe(1);
    expect(alphaPolicy.passages[0]?.content).toContain("12%");
    expect(alphaPolicy.passages.every((passage) => passage.similarity >= 0.18)).toBe(true);
    // Every returned passage belongs to company A, never company B.
    expect(JSON.stringify(alphaPolicy)).not.toContain("4%");
    expect(JSON.stringify(alphaPolicy)).not.toContain("Beta");
    expect(alphaReply.result?.content?.[0]?.text).toContain("12%");

    const betaReply = await callTool(
      "search_sales_policy",
      { question },
      beta.account.token,
    );
    expect(betaReply.result?.isError).toBeFalsy();
    const betaPolicy = betaReply.result?.structuredContent as unknown as PolicyReply;
    expect(betaPolicy.abstained).toBe(false);
    expect(betaPolicy.passages[0]?.content).toContain("4%");
    expect(JSON.stringify(betaPolicy)).not.toContain("12%");
    expect(JSON.stringify(betaPolicy)).not.toContain("Alpha");

    const offTopic = await callTool(
      "search_sales_policy",
      { question: "How do I reset the coffee machine?" },
      alpha.account.token,
    );
    expect(offTopic.result?.isError).toBeFalsy();
    const abstained = offTopic.result?.structuredContent as unknown as PolicyReply;
    expect(abstained.abstained).toBe(true);
    expect(abstained.passages).toEqual([]);
    expect(abstained.message.toLowerCase()).toContain("do not cover");
    expect(offTopic.result?.content?.[0]?.text).toContain("do not cover");

    const alphaProductsReply = await callTool(
      "find_products",
      { query: "thermal flask for hot drinks" },
      alpha.account.token,
    );
    expect(alphaProductsReply.result?.isError).toBeFalsy();
    const alphaProducts =
      alphaProductsReply.result?.structuredContent as unknown as ProductReply;
    expect(alphaProducts.abstained).toBe(false);
    expect(alphaProducts.products[0]?.product).toBe(ALPHA.product);
    expect(alphaProducts.products[0]?.description).toBe(ALPHA.description);
    expect(JSON.stringify(alphaProducts)).not.toContain(BETA.product);
    expect(JSON.stringify(alphaProducts)).not.toContain("solar");

    const betaProductsReply = await callTool(
      "find_products",
      { query: "solar lamp for camping" },
      beta.account.token,
    );
    expect(betaProductsReply.result?.isError).toBeFalsy();
    const betaProducts =
      betaProductsReply.result?.structuredContent as unknown as ProductReply;
    expect(betaProducts.abstained).toBe(false);
    expect(betaProducts.products[0]?.product).toBe(BETA.product);
    expect(JSON.stringify(betaProducts)).not.toContain(ALPHA.product);

    // Company A asking for company B's kind of product gets the honest
    // abstention, not a close match from B's catalogue.
    const wrongCompanyProduct = await callTool(
      "find_products",
      { query: "solar lamp for camping" },
      alpha.account.token,
    );
    const noProduct =
      wrongCompanyProduct.result?.structuredContent as unknown as ProductReply;
    expect(noProduct.abstained).toBe(true);
    expect(noProduct.products).toEqual([]);
    expect(noProduct.message.toLowerCase()).toContain("no matching product");
  }, 120_000);

  it("lets an admin add and replace one policy document without touching other companies", async () => {
    type SavedDocument = {
      documentKey: string;
      title: string;
      lineCount: number;
      model: string;
      replaced: boolean;
    };
    type PolicyReply = {
      abstained: boolean;
      passages: { document: string; line: number; content: string }[];
      message: string;
    };

    const first = await callTool(
      "add_policy_document",
      {
        documentKey: "shipping",
        title: "Shipping policy",
        text:
          "1. Standard shipping is free on orders over 500.\n" +
          "2. Express shipping costs 75 and arrives in two business days.",
      },
      alpha.account.token,
    );
    expect(first.result?.isError).toBeFalsy();
    const savedFirst = first.result?.structuredContent as unknown as SavedDocument;
    expect(savedFirst).toEqual({
      documentKey: "shipping",
      title: "Shipping policy",
      lineCount: 2,
      model: TEST_EMBEDDING_MODEL,
      replaced: false,
    });

    const beforeReplace = await callTool(
      "search_sales_policy",
      { question: "How much does express shipping cost?" },
      alpha.account.token,
    );
    const beforePolicy =
      beforeReplace.result?.structuredContent as unknown as PolicyReply;
    expect(beforePolicy.abstained).toBe(false);
    expect(beforePolicy.passages[0]?.document).toBe("shipping");
    expect(beforePolicy.passages[0]?.line).toBe(2);
    expect(beforePolicy.passages[0]?.content).toContain("75");
    expect(JSON.stringify(beforePolicy)).not.toContain("4%");

    // Company B cannot see the document company A's admin just added.
    const otherCompany = await callTool(
      "search_sales_policy",
      { question: "How much does express shipping cost?" },
      beta.account.token,
    );
    const otherPolicy =
      otherCompany.result?.structuredContent as unknown as PolicyReply;
    expect(otherPolicy.abstained).toBe(true);
    expect(otherPolicy.passages).toEqual([]);
    expect(JSON.stringify(otherPolicy)).not.toContain("shipping");

    const replacement = await callTool(
      "add_policy_document",
      {
        documentKey: "shipping",
        title: "Shipping policy",
        text: "1. Express shipping is now free for all orders.",
      },
      alpha.account.token,
    );
    expect(replacement.result?.isError).toBeFalsy();
    const savedReplacement =
      replacement.result?.structuredContent as unknown as SavedDocument;
    expect(savedReplacement.replaced).toBe(true);
    expect(savedReplacement.lineCount).toBe(1);

    const afterReplace = await callTool(
      "search_sales_policy",
      { question: "How much does express shipping cost?" },
      alpha.account.token,
    );
    const afterPolicy =
      afterReplace.result?.structuredContent as unknown as PolicyReply;
    expect(afterPolicy.abstained).toBe(false);
    expect(afterPolicy.passages).toHaveLength(1);
    expect(afterPolicy.passages[0]?.line).toBe(1);
    expect(afterPolicy.passages[0]?.content).toContain("free for all orders");
    expect(JSON.stringify(afterPolicy)).not.toContain("75");

    // The replacement removed the old line 2 in the same transaction.
    const stored = await forTenant(alpha.account.orgId, (db) =>
      db.query<{ line: number }>(
        `select p.line
           from policy_passages as p
           join policy_documents as d
             on d.org_id = p.org_id and d.document_id = p.document_id
          where p.org_id = $1 and d.document_key = 'shipping'
          order by p.line`,
        [alpha.account.orgId],
      ),
    );
    expect(stored.rows.map((row) => row.line)).toEqual([1]);

    // An oversized document gets a clear error and changes nothing.
    const tooLarge = await callTool(
      "add_policy_document",
      {
        documentKey: "huge",
        title: "Huge policy",
        text: `1. ${"x".repeat(20_001)}`,
      },
      alpha.account.token,
    );
    expect(tooLarge.result?.isError).toBe(true);
    expect(tooLarge.result?.content?.[0]?.text).toContain("too large");
    const noHuge = await forTenant(alpha.account.orgId, (db) =>
      db.query<{ n: number }>(
        `select count(*)::int as n
           from policy_documents
          where org_id = $1 and document_key = 'huge'`,
        [alpha.account.orgId],
      ),
    );
    expect(noHuge.rows[0]?.n).toBe(0);

    // A malformed numbered list is refused before anything is embedded or saved.
    const malformed = await callTool(
      "add_policy_document",
      {
        documentKey: "broken",
        title: "Broken policy",
        text: "1. First rule.\nNot a numbered rule.",
      },
      alpha.account.token,
    );
    expect(malformed.result?.isError).toBe(true);
    expect(malformed.result?.content?.[0]?.text).toContain("not a numbered rule");
  }, 120_000);

  it("filters and pages orders without crossing companies, even with another company's cursor", async () => {
    const betaFirst = (
      await callTool("list_orders", { limit: 1 }, beta.account.token)
    ).result?.structuredContent as unknown as {
      orders: { orderNumber: string; customer: string }[];
      page: { nextCursor: string | null };
    };
    expect(betaFirst.page.nextCursor).toBeTruthy();

    const alphaPage = (
      await callTool(
        "list_orders",
        { limit: 25, cursor: betaFirst.page.nextCursor },
        alpha.account.token,
      )
    ).result?.structuredContent as unknown as {
      orders: { orderNumber: string; customer: string }[];
      summary: { orders: number };
    };

    // The cursor names a real beta row, but every row this caller can see is
    // alpha's; a cursor is a position, never a key to another company's data.
    expect(alphaPage.orders.every((order) => order.customer === ALPHA.customer)).toBe(true);
    expect(alphaPage.summary.orders).toBe(ALPHA.orders.length);

    for (const filter of [
      { customer: BETA.customer },
      { product: BETA.product },
      { from: "2026-02-10", to: "2026-02-10" },
    ]) {
      const reply = await callTool("list_orders", filter, alpha.account.token);
      expectNoCompanyData(reply, BETA);
      const page = reply.result?.structuredContent as unknown as {
        orders: unknown[];
        summary: { orders: number };
      };
      expect(page.orders).toEqual([]);
      expect(page.summary.orders).toBe(0);
    }
  }, 120_000);

  it("refuses a write that names the other company's customer or product", async () => {
    const foreignCustomer = await callTool(
      "create_order",
      { customer: BETA.customer, lines: [{ product: ALPHA.product, quantity: 1 }] },
      alpha.account.token,
    );
    expect(foreignCustomer.result?.isError).toBe(true);

    const missingCustomer = await callTool(
      "create_order",
      { customer: "Nobody At All", lines: [{ product: ALPHA.product, quantity: 1 }] },
      alpha.account.token,
    );
    expect(missingCustomer.result?.isError).toBe(true);
    // Existence is information: both answers must read the same.
    expect(missingCustomer.result?.content?.[0]?.text?.replace("Nobody At All", BETA.customer)).toBe(
      foreignCustomer.result?.content?.[0]?.text,
    );

    const foreignProduct = await callTool(
      "create_order",
      { customer: ALPHA.customer, lines: [{ product: BETA.product, quantity: 1 }] },
      alpha.account.token,
    );
    expect(foreignProduct.result?.isError).toBe(true);

    const betaBefore = await callTool("list_orders", { limit: 25 }, beta.account.token);
    const betaPageBefore = betaBefore.result?.structuredContent as unknown as {
      summary: { orders: number; revenue: number };
    };

    const created = await callTool(
      "create_order",
      {
        customer: ALPHA.customer,
        orderNumber: "MATRIX-A-3",
        orderedOn: "2026-03-01",
        lines: [{ product: ALPHA.product, quantity: 2 }],
      },
      alpha.account.token,
    );
    expect(created.result?.isError).toBeFalsy();

    const betaAfter = await callTool("list_orders", { limit: 25 }, beta.account.token);
    const betaPageAfter = betaAfter.result?.structuredContent as unknown as {
      summary: { orders: number; revenue: number };
    };
    expect(betaPageAfter.summary).toEqual(betaPageBefore.summary);
  }, 120_000);
});

/**
 * The check RLS cannot give us: connect as the Neon owner, which has
 * BYPASSRLS, run each reviewed query for company A, and require exactly the
 * answer the connector gave under company A's policies.
 */
async function withOwner<T>(work: (db: PgClient) => Promise<T>): Promise<T> {
  // Declared only when vitest.config.ts sets LOCAL_TESTS (cloudflare.config.ts),
  // so the deployed Worker never needs an owner connection string.
  const url = (env as unknown as { DATABASE_URL?: string }).DATABASE_URL;
  if (typeof url !== "string" || url === "") {
    throw new Error("DATABASE_URL is not set for the owner connection.");
  }

  const client = new pg.Client({
    connectionString: url.replace(/sslmode=(require|prefer|verify-ca)\b/g, "sslmode=verify-full"),
    connectionTimeoutMillis: 10_000,
    query_timeout: 20_000,
  });
  client.on("error", () => {});

  await client.connect();
  try {
    return await work(client as unknown as PgClient);
  } finally {
    await client.end().catch(() => {});
  }
}

describe("query hygiene: every query filters by org_id without relying on RLS", () => {
  it("gives the owner role the same answer as the connector for every question", async () => {
    // One connection per role: opening a fresh Neon connection per question
    // would dominate the test time without testing anything extra.
    const connectorAnswers = await forTenant(alpha.account.orgId, async (db) => {
      const answers = [];
      for (const question of QUESTION_IDS) {
        answers.push(await runQuestion(db, question, alpha.account.orgId, { limit: 25, months: 36 }));
      }
      return answers;
    });
    const ownerAnswers = await withOwner(async (db) => {
      const answers = [];
      for (const question of QUESTION_IDS) {
        answers.push(await runQuestion(db, question, alpha.account.orgId, { limit: 25, months: 36 }));
      }
      return answers;
    });

    QUESTION_IDS.forEach((question, index) => {
      expect(ownerAnswers[index], `${question} depends on RLS to hide another company`).toEqual(
        connectorAnswers[index],
      );
    });
  }, 300_000);

  it("gives the owner role the same answer for every comparison", async () => {
    const connectorAnswers = await forTenant(alpha.account.orgId, async (db) => {
      const answers = [];
      for (const question of COMPARISON_IDS) {
        answers.push(await runComparison(db, question, alpha.account.orgId));
      }
      return answers;
    });
    const ownerAnswers = await withOwner(async (db) => {
      const answers = [];
      for (const question of COMPARISON_IDS) {
        answers.push(await runComparison(db, question, alpha.account.orgId));
      }
      return answers;
    });

    COMPARISON_IDS.forEach((question, index) => {
      expect(ownerAnswers[index], `${question} depends on RLS to hide another company`).toEqual(
        connectorAnswers[index],
      );
    });
  }, 300_000);

  it("keeps list_orders and get_sales_summary honest without RLS", async () => {
    const connector = await forTenant(alpha.account.orgId, async (db) => ({
      page: await listOrders(db, alpha.account.orgId, {}, 25, null),
      summary: await getSalesSummary(db, alpha.account.orgId, "customer", { limit: 25, months: 12 }),
    }));
    const owner = await withOwner(async (db) => ({
      page: await listOrders(db, alpha.account.orgId, {}, 25, null),
      // If the org filter were missing, the owner would see Beta's order for a
      // Beta-only filter; the connector would not. Requiring empty proves the
      // filter is in the SQL, not only in the policy.
      filtered: await listOrders(db, alpha.account.orgId, { customer: BETA.customer }, 25, null),
      summary: await getSalesSummary(db, alpha.account.orgId, "customer", { limit: 25, months: 12 }),
    }));
    expect(owner.page).toEqual(connector.page);
    expect(owner.filtered.orders).toEqual([]);
    expect(owner.summary).toEqual(connector.summary);
  }, 120_000);

  it("keeps policy and product search filtered by org_id without RLS", async () => {
    const questionVector = deterministicEmbedding("What standard discount can sales staff give?");
    const productVector = deterministicEmbedding("thermal flask for hot drinks");

    const search = async (db: PgClient) => ({
      policy: await searchPolicyPassages(
        db,
        alpha.account.orgId,
        TEST_EMBEDDING_MODEL,
        questionVector,
      ),
      products: await findProductsByDescription(
        db,
        alpha.account.orgId,
        TEST_EMBEDDING_MODEL,
        productVector,
        5,
      ),
    });

    const connector = await forTenant(alpha.account.orgId, search);
    const owner = await withOwner(search);

    // If the org filter were missing, the owner would also see company B's
    // identical discounts document and solar lamp; the connector would not.
    expect(owner).toEqual(connector);
    expect(connector.policy.passages.length).toBeGreaterThan(0);
    expect(JSON.stringify(connector.policy)).not.toContain("4%");
    expect(JSON.stringify(connector.policy)).not.toContain("Beta");
    expect(connector.products.products[0]?.product).toBe(ALPHA.product);
    expect(JSON.stringify(connector.products)).not.toContain(BETA.product);
  }, 120_000);

  it("cannot resolve another company's names even as the owner", async () => {
    const lines: NewOrderLine[] = [{ product: ALPHA.product, quantity: 1 }];

    await withOwner(async (db) => {
      await expect(
        createOrder(db, alpha.account.orgId, { customer: BETA.customer, lines }),
      ).rejects.toBeInstanceOf(OrderInputError);

      await expect(
        createOrder(db, alpha.account.orgId, {
          customer: ALPHA.customer,
          lines: [{ product: BETA.product, quantity: 1 }],
        }),
      ).rejects.toBeInstanceOf(OrderInputError);
    });
  }, 120_000);
});
