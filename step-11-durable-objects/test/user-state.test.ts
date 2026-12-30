import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { applyAuthSchema } from "./schema";
import worker from "../src/index";
import { auth, mcpResource } from "../src/auth";
import { forTenant } from "../src/db";
import { tenantObjectName } from "../src/tenant";
import {
  DRAFT_TTL_MS,
  userStateFor,
  type DraftOrder,
} from "../src/user-state";

/**
 * Durable Object state (step 11).
 *
 * These tests use the real Worker, real auth D1, real Durable Object binding
 * and real Neon branch. They prove what a unit mock cannot:
 *
 * - the same user in two companies gets two different objects;
 * - a draft built across several tool calls survives until submit, and
 *   submit creates the real order before clearing it;
 * - failed validation keeps the draft for correction;
 * - the rate limit lets exactly 20 calls through a minute, even when 25 calls
 *   arrive at the same instant;
 * - a draft untouched for 24 hours can be expired.
 */

const PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost:5173";
const RUN_ID = crypto.randomUUID().slice(0, 8);

type JsonRpcReply = {
  result?: {
    content?: { type: string; text?: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

type Account = {
  userId: string;
  orgId: string;
  email: string;
  token: string;
};

type DraftView = {
  customer: string | null;
  orderNumber: string | null;
  orderedOn: string | null;
  lines: { product: string; quantity: number }[];
  updatedAt: string;
};

type CreatedOrder = {
  orderNumber: string;
  orderedOn: string;
  customer: string;
  city: string;
  lines: { lineNo: number; product: string; quantity: number; unitPrice: number; lineTotal: number }[];
  total: number;
};

const CUSTOMER = "Draft Customer Co";
const PRODUCT = "Draft Widget";
const PRODUCT_TWO = "Draft Gadget";

let draftUser: Account;
let limitUser: Account;
let secondOrgId: string;
let secondOrgToken: string;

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

async function signUp(email: string, name: string): Promise<Account> {
  const response = await fetchWorker(
    new Request(`${BASE_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL },
      body: JSON.stringify({ email, password: "password123", name }),
    }),
  );
  expect(response.status).toBe(200);

  const body = (await response.json()) as { user: { id: string } };
  const membership = await env.AUTH_DB.prepare(
    "SELECT organizationId FROM member WHERE userId = ?1 LIMIT 1",
  )
    .bind(body.user.id)
    .first<{ organizationId: string }>();
  expect(membership, "sign-up should attach a personal company").toBeTruthy();

  const orgId = membership!.organizationId;
  return {
    userId: body.user.id,
    orgId,
    email,
    token: await mintToken(body.user.id, orgId),
  };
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
  const body = await response.text();
  expect(response.status, `${method} returned: ${body.slice(0, 400)}`).toBe(200);

  if (body.trimStart().startsWith("{")) return JSON.parse(body) as JsonRpcReply;

  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  expect(dataLine, `no JSON or SSE data line in: ${body}`).toBeDefined();
  return JSON.parse(dataLine!.slice("data: ".length)) as JsonRpcReply;
}

function callTool(name: string, args: Record<string, unknown>, token: string) {
  return rpc("tools/call", { name, arguments: args }, token, name);
}

function draftFrom(reply: JsonRpcReply): DraftView | null {
  expect(reply.result?.isError).toBeFalsy();
  const structured = reply.result?.structuredContent as unknown as {
    draft: DraftView | null;
  };
  return structured.draft;
}

beforeAll(async () => {
  await applyAuthSchema(env.AUTH_DB);

  draftUser = await signUp(`draft-user-${RUN_ID}@test.test`, "Draft User");
  limitUser = await signUp(`limit-user-${RUN_ID}@test.test`, "Limit User");

  // Give the draft user a second company so the same user id appears in two
  // tenants. It uses the shared tier by default.
  secondOrgId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `insert into organization (id, name, slug, createdAt) values (?1, ?2, ?3, ?4)`,
    ).bind(secondOrgId, "Draft Second Co", `draft-second-${RUN_ID}`, now),
    env.AUTH_DB.prepare(
      `insert into member (id, organizationId, userId, role, createdAt)
       values (?1, ?2, ?3, 'admin', ?4)`,
    ).bind(crypto.randomUUID(), secondOrgId, draftUser.userId, now),
  ]);
  secondOrgToken = await mintToken(draftUser.userId, secondOrgId);

  await forTenant(draftUser.orgId, async (db) => {
    await db.query(
      `insert into customers (org_id, name, email, city)
       values ($1, $2, $3, $4)`,
      [draftUser.orgId, CUSTOMER, `draft-customer-${RUN_ID}@test.test`, "Karachi"],
    );
    const category = await db.query<{ category_id: string }>(
      `insert into categories (org_id, name) values ($1, $2) returning category_id`,
      [draftUser.orgId, "Draft Goods"],
    );
    for (const [name, price] of [
      [PRODUCT, 25],
      [PRODUCT_TWO, 10],
    ] as const) {
      await db.query(
        `insert into products (org_id, name, category_id, list_price)
         values ($1, $2, $3, $4)`,
        [draftUser.orgId, name, category.rows[0]!.category_id, price],
      );
    }
  });
}, 120_000);

afterAll(async () => {
  await userStateFor(draftUser).clearDraft().catch(() => {});
  await userStateFor({ orgId: secondOrgId, userId: draftUser.userId })
    .clearDraft()
    .catch(() => {});
  await userStateFor(limitUser).clearDraft().catch(() => {});

  await forTenant(draftUser.orgId, async (db) => {
    for (const table of [
      "order_items",
      "orders",
      "products",
      "categories",
      "customers",
      "company_settings",
    ]) {
      await db.query(`delete from ${table} where org_id = $1`, [draftUser.orgId]);
    }
  }).catch(() => {});
}, 120_000);

describe("UserState Durable Object", () => {
  it("gives the same user id in two companies two different objects", async () => {
    expect(
      tenantObjectName({ orgId: draftUser.orgId, userId: draftUser.userId }),
    ).not.toBe(
      tenantObjectName({ orgId: secondOrgId, userId: draftUser.userId }),
    );

    const added = await callTool(
      "add_to_draft",
      { customer: CUSTOMER, product: PRODUCT, quantity: 2 },
      draftUser.token,
    );
    expect(added.result?.isError).toBeFalsy();

    // The same user, now acting in the second company, must not see the draft.
    const otherCompany = draftFrom(await callTool("view_draft", {}, secondOrgToken));
    expect(otherCompany).toBeNull();

    const ownCompany = draftFrom(await callTool("view_draft", {}, draftUser.token));
    expect(ownCompany?.customer).toBe(CUSTOMER);
    expect(ownCompany?.lines).toEqual([{ product: PRODUCT, quantity: 2 }]);
  });

  it("builds a draft over several calls, then submits it as a real order", async () => {
    const cleared = await callTool("clear_draft", {}, draftUser.token);
    expect(cleared.result?.isError).toBeFalsy();
    expect(draftFrom(await callTool("view_draft", {}, draftUser.token))).toBeNull();

    const first = await callTool(
      "add_to_draft",
      {
        customer: CUSTOMER,
        orderNumber: `DRAFT-${RUN_ID}`,
        orderedOn: "2026-05-01",
        product: PRODUCT,
        quantity: 2,
      },
      draftUser.token,
    );
    expect(first.result?.isError).toBeFalsy();

    // The same product adds up in the single line; another product adds a line.
    await callTool(
      "add_to_draft",
      { product: PRODUCT, quantity: 3 },
      draftUser.token,
    );
    await callTool(
      "add_to_draft",
      { product: PRODUCT_TWO, quantity: 1 },
      draftUser.token,
    );

    const draft = draftFrom(await callTool("view_draft", {}, draftUser.token));
    expect(draft?.customer).toBe(CUSTOMER);
    expect(draft?.orderNumber).toBe(`DRAFT-${RUN_ID}`);
    expect(draft?.orderedOn).toBe("2026-05-01");
    expect(draft?.lines).toEqual([
      { product: PRODUCT, quantity: 5 },
      { product: PRODUCT_TWO, quantity: 1 },
    ]);

    const submitted = await callTool("submit_draft", {}, draftUser.token);
    expect(submitted.result?.isError).toBeFalsy();
    const order = submitted.result?.structuredContent as unknown as CreatedOrder;
    expect(order.orderNumber).toBe(`DRAFT-${RUN_ID}`);
    expect(order.orderedOn).toBe("2026-05-01");
    expect(order.customer).toBe(CUSTOMER);
    expect(order.lines.map((line) => [line.product, line.quantity, line.unitPrice])).toEqual([
      [PRODUCT, 5, 25],
      [PRODUCT_TWO, 1, 10],
    ]);
    expect(order.total).toBe(135);

    // The draft is gone only after the order was saved, and the order is real.
    expect(draftFrom(await callTool("view_draft", {}, draftUser.token))).toBeNull();

    const listed = await callTool(
      "list_orders",
      { customer: CUSTOMER, limit: 25 },
      draftUser.token,
    );
    expect(listed.result?.isError).toBeFalsy();
    const page = listed.result?.structuredContent as unknown as {
      orders: { orderNumber: string; total: number }[];
    };
    expect(page.orders.find((entry) => entry.orderNumber === `DRAFT-${RUN_ID}`)?.total).toBe(135);
  });

  it("keeps the draft when submit validation fails, so it can be corrected", async () => {
    const missingCustomer = await callTool(
      "add_to_draft",
      { product: PRODUCT, quantity: 1 },
      draftUser.token,
    );
    expect(missingCustomer.result?.isError).toBeFalsy();

    const noCustomer = await callTool("submit_draft", {}, draftUser.token);
    expect(noCustomer.result?.isError).toBe(true);
    expect(noCustomer.result?.content?.[0]?.text).toContain("no customer");
    expect(draftFrom(await callTool("view_draft", {}, draftUser.token))?.lines).toEqual([
      { product: PRODUCT, quantity: 1 },
    ]);

    await callTool("clear_draft", {}, draftUser.token);

    const missingProduct = await callTool(
      "add_to_draft",
      { customer: CUSTOMER, product: "No Such Product", quantity: 1 },
      draftUser.token,
    );
    expect(missingProduct.result?.isError).toBeFalsy();

    const badProduct = await callTool("submit_draft", {}, draftUser.token);
    expect(badProduct.result?.isError).toBe(true);
    expect(badProduct.result?.content?.[0]?.text).toContain("No Such Product");
    // The draft was not cleared on the failed submit.
    const stillThere = draftFrom(await callTool("view_draft", {}, draftUser.token));
    expect(stillThere?.customer).toBe(CUSTOMER);
    expect(stillThere?.lines).toEqual([{ product: "No Such Product", quantity: 1 }]);

    await callTool("clear_draft", {}, draftUser.token);
  });

  it("expires a draft untouched for 24 hours", async () => {
    const added = await callTool(
      "add_to_draft",
      { customer: CUSTOMER, product: PRODUCT, quantity: 1 },
      draftUser.token,
    );
    expect(added.result?.isError).toBeFalsy();

    const stub = userStateFor(draftUser);
    expect(await stub.expireStaleDraft(Date.now() + DRAFT_TTL_MS - 60_000)).toBe(false);
    expect(draftFrom(await callTool("view_draft", {}, draftUser.token))).not.toBeNull();

    expect(await stub.expireStaleDraft(Date.now() + DRAFT_TTL_MS + 60_000)).toBe(true);
    expect(draftFrom(await callTool("view_draft", {}, draftUser.token))).toBeNull();
  });

  it("allows exactly 20 simultaneous write calls a minute and returns a recoverable error", async () => {
    const replies = await Promise.all(
      Array.from({ length: 25 }, (_, index) =>
        callTool(
          "add_to_draft",
          { product: `Rate Product ${index}`, quantity: 1 },
          limitUser.token,
        ),
      ),
    );

    const allowed = replies.filter((reply) => reply.result?.isError !== true);
    const refused = replies.filter((reply) => reply.result?.isError === true);
    expect(allowed).toHaveLength(20);
    expect(refused).toHaveLength(5);

    for (const reply of refused) {
      const text = reply.result?.content?.[0]?.text ?? "";
      expect(text).toContain("Write rate limit reached");
      expect(text).toContain("at most 20 write-tool calls per user per minute");
      expect(text).toContain("Read-only tools still work.");
      const seconds = Number(/Try again in (\d+) second/.exec(text)?.[1]);
      expect(seconds).toBeGreaterThanOrEqual(1);
      expect(seconds).toBeLessThanOrEqual(60);
    }

    // Read-only tools are not blocked, and the accepted calls were not lost.
    const view = await callTool("view_draft", {}, limitUser.token);
    const draft = draftFrom(view);
    expect(draft?.lines).toHaveLength(20);
    expect(new Set(draft?.lines.map((line) => line.product)).size).toBe(20);

    // The limit is still in force for the next write call.
    const next = await callTool(
      "add_to_draft",
      { product: "One Too Many", quantity: 1 },
      limitUser.token,
    );
    expect(next.result?.isError).toBe(true);
    expect(next.result?.content?.[0]?.text).toContain("Write rate limit reached");
  }, 60_000);
});
