/// <reference types="@cloudflare/vitest-plugin/types" />
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { applyAuthSchema } from "./schema";
import worker from "../src/index";
import { auth, mcpResource } from "../src/auth";
import { forTenant } from "../src/db";
import type { ReportStatusView } from "../src/reports";

/**
 * Durable sales reports through Cloudflare Workflows (step 13).
 *
 * These tests use the real Worker, auth D1, the local Workflows runtime and
 * real Neon branches. They prove:
 * - a report reads a year in pages (more than one page here), totals it by
 *   month, product and customer, and waits for approval before publishing;
 * - get_report_status and approve_report refuse another company's run, and a
 *   non-admin cannot approve;
 * - a failed step is retried before the report continues;
 * - an approval that times out ends as refused, not published;
 * - demoting the approver between approval and the publish step ends the run
 *   as refused, so the report is not published.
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

let adminA: Account;
let memberA: Account;
let adminB: Account;
let approver: Account;
let starter: Account;
let timeoutUser: Account;
let retryUser: Account;
let memberATokenInCompanyA: string;
let starterTokenInCompanyC: string;

const prefixes = new Map<string, string>();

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

function expectOk(reply: JsonRpcReply): Record<string, unknown> {
  expect(reply.result?.isError, reply.result?.content?.[0]?.text).toBeFalsy();
  return reply.result?.structuredContent as Record<string, unknown>;
}

async function startReportAsync(token: string, year: number): Promise<string> {
  const started = expectOk(await callTool("start_sales_report", { year }, token));
  expect(started).toMatchObject({ year, status: "queued" });
  return started.reportId as string;
}

async function waitForReport(
  token: string,
  reportId: string,
  predicate: (status: ReportStatusView) => boolean,
  timeoutMs = 30_000,
): Promise<ReportStatusView> {
  const started = Date.now();
  for (;;) {
    const status = expectOk(
      await callTool("get_report_status", { reportId }, token),
    ) as unknown as ReportStatusView;
    if (predicate(status)) return status;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`report did not finish in time: ${JSON.stringify(status)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Creates two customers, two products and one simple order for a small report. */
async function seedSmallSales(orgId: string, year: number, prefix: string): Promise<void> {
  prefixes.set(orgId, prefix);
  await forTenant(orgId, async (db) => {
    const customerA = await db.query<{ customer_id: string }>(
      `insert into customers (org_id, name, email, city)
       values ($1, $2, $3, 'Karachi')
       returning customer_id`,
      [orgId, `${prefix} Customer A`, `${prefix.toLowerCase()}-a@test.test`],
    );
    const customerB = await db.query<{ customer_id: string }>(
      `insert into customers (org_id, name, email, city)
       values ($1, $2, $3, 'Lahore')
       returning customer_id`,
      [orgId, `${prefix} Customer B`, `${prefix.toLowerCase()}-b@test.test`],
    );
    const category = await db.query<{ category_id: string }>(
      `insert into categories (org_id, name) values ($1, $2) returning category_id`,
      [orgId, `${prefix} Paper`],
    );
    const product = await db.query<{ product_id: string }>(
      `insert into products (org_id, name, category_id, list_price)
       values ($1, $2, $3, 10)
       returning product_id`,
      [orgId, `${prefix} Paper`, category.rows[0]!.category_id],
    );

    const order1 = await db.query<{ order_id: string }>(
      `insert into orders (org_id, order_number, ordered_on, customer_id)
       values ($1, $2, $3, $4)
       returning order_id`,
      [
        orgId,
        `${prefix}-${year}-1`,
        `${year}-01-10`,
        customerA.rows[0]!.customer_id,
      ],
    );
    const order2 = await db.query<{ order_id: string }>(
      `insert into orders (org_id, order_number, ordered_on, customer_id)
       values ($1, $2, $3, $4)
       returning order_id`,
      [
        orgId,
        `${prefix}-${year}-2`,
        `${year}-03-05`,
        customerB.rows[0]!.customer_id,
      ],
    );

    await db.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       values ($1, $2, 1, $3, 1, 10)`,
      [orgId, order1.rows[0]!.order_id, product.rows[0]!.product_id],
    );
    await db.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       select $1, $2, line_no, $3, 2, 10
       from generate_series(1, 2) as line_no`,
      [orgId, order2.rows[0]!.order_id, product.rows[0]!.product_id],
    );
  });
}

/**
 * Seeds 105 lines in 2025 across three orders (so the report reads two pages of
 * 100 lines) and an extra ten lines in 2024 that the 2025 report must ignore.
 */
async function seedLargeSales(orgId: string, prefix: string): Promise<void> {
  prefixes.set(orgId, prefix);
  await forTenant(orgId, async (db) => {
    const customerA = await db.query<{ customer_id: string }>(
      `insert into customers (org_id, name, email, city)
       values ($1, $2, $3, 'Karachi')
       returning customer_id`,
      [orgId, `${prefix} Customer A`, `${prefix.toLowerCase()}-a@test.test`],
    );
    const customerB = await db.query<{ customer_id: string }>(
      `insert into customers (org_id, name, email, city)
       values ($1, $2, $3, 'Lahore')
       returning customer_id`,
      [orgId, `${prefix} Customer B`, `${prefix.toLowerCase()}-b@test.test`],
    );
    const paperCategory = await db.query<{ category_id: string }>(
      `insert into categories (org_id, name) values ($1, $2) returning category_id`,
      [orgId, `${prefix} Paper`],
    );
    const inkCategory = await db.query<{ category_id: string }>(
      `insert into categories (org_id, name) values ($1, $2) returning category_id`,
      [orgId, `${prefix} Ink`],
    );
    const paper = await db.query<{ product_id: string }>(
      `insert into products (org_id, name, category_id, list_price)
       values ($1, $2, $3, 10)
       returning product_id`,
      [orgId, `${prefix} Paper`, paperCategory.rows[0]!.category_id],
    );
    const ink = await db.query<{ product_id: string }>(
      `insert into products (org_id, name, category_id, list_price)
       values ($1, $2, $3, 20)
       returning product_id`,
      [orgId, `${prefix} Ink`, inkCategory.rows[0]!.category_id],
    );

    const order1 = await db.query<{ order_id: string }>(
      `insert into orders (org_id, order_number, ordered_on, customer_id)
       values ($1, $2, '2025-01-15', $3)
       returning order_id`,
      [orgId, `${prefix}-2025-1`, customerA.rows[0]!.customer_id],
    );
    const order2 = await db.query<{ order_id: string }>(
      `insert into orders (org_id, order_number, ordered_on, customer_id)
       values ($1, $2, '2025-02-10', $3)
       returning order_id`,
      [orgId, `${prefix}-2025-2`, customerB.rows[0]!.customer_id],
    );
    const order3 = await db.query<{ order_id: string }>(
      `insert into orders (org_id, order_number, ordered_on, customer_id)
       values ($1, $2, '2025-02-20', $3)
       returning order_id`,
      [orgId, `${prefix}-2025-3`, customerA.rows[0]!.customer_id],
    );
    const orderOld = await db.query<{ order_id: string }>(
      `insert into orders (org_id, order_number, ordered_on, customer_id)
       values ($1, $2, '2024-12-20', $3)
       returning order_id`,
      [orgId, `${prefix}-2024-1`, customerA.rows[0]!.customer_id],
    );

    await db.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       select $1, $2, line_no, $3, 1, 10
       from generate_series(1, 40) as line_no`,
      [orgId, order1.rows[0]!.order_id, paper.rows[0]!.product_id],
    );
    await db.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       select $1, $2, line_no, $3, 2, 20
       from generate_series(1, 40) as line_no`,
      [orgId, order2.rows[0]!.order_id, ink.rows[0]!.product_id],
    );
    await db.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       select $1, $2, line_no, $3, 1, 10
       from generate_series(1, 25) as line_no`,
      [orgId, order3.rows[0]!.order_id, paper.rows[0]!.product_id],
    );
    await db.query(
      `insert into order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       select $1, $2, line_no, $3, 1, 10
       from generate_series(1, 10) as line_no`,
      [orgId, orderOld.rows[0]!.order_id, paper.rows[0]!.product_id],
    );
  });
}

async function reportsCount(orgId: string, reportId?: string): Promise<number> {
  return await forTenant(orgId, async (db) => {
    const result = reportId
      ? await db.query<{ count: number }>(
          `select count(*)::int as count from reports where org_id = $1 and report_id = $2`,
          [orgId, reportId],
        )
      : await db.query<{ count: number }>(
          `select count(*)::int as count from reports where org_id = $1`,
          [orgId],
        );
    return Number(result.rows[0]?.count ?? 0);
  });
}

beforeAll(async () => {
  await applyAuthSchema(env.AUTH_DB);

  adminA = await signUp(`report-admin-a-${RUN_ID}@test.test`, "Report Admin A");
  memberA = await signUp(`report-member-a-${RUN_ID}@test.test`, "Report Member A");
  adminB = await signUp(`report-admin-b-${RUN_ID}@test.test`, "Report Admin B");
  approver = await signUp(`report-approver-${RUN_ID}@test.test`, "Report Approver");
  starter = await signUp(`report-starter-${RUN_ID}@test.test`, "Report Starter");
  timeoutUser = await signUp(`report-timeout-${RUN_ID}@test.test`, "Report Timeout");
  retryUser = await signUp(`report-retry-${RUN_ID}@test.test`, "Report Retry");

  const now = new Date().toISOString();
  await env.AUTH_DB.prepare(
    `insert into member (id, organizationId, userId, role, createdAt)
     values (?1, ?2, ?3, 'member', ?4)`,
  )
    .bind(crypto.randomUUID(), adminA.orgId, memberA.userId, now)
    .run();
  memberATokenInCompanyA = await mintToken(memberA.userId, adminA.orgId);

  await env.AUTH_DB.prepare(
    `insert into member (id, organizationId, userId, role, createdAt)
     values (?1, ?2, ?3, 'member', ?4)`,
  )
    .bind(crypto.randomUUID(), approver.orgId, starter.userId, now)
    .run();
  starterTokenInCompanyC = await mintToken(starter.userId, approver.orgId);

  await seedLargeSales(adminA.orgId, `R${RUN_ID}Main`);
  await seedSmallSales(adminB.orgId, 2025, `R${RUN_ID}Other`);
  await seedSmallSales(approver.orgId, 2026, `R${RUN_ID}Approve`);
  await seedSmallSales(timeoutUser.orgId, 2026, `R${RUN_ID}Timeout`);
  await seedSmallSales(retryUser.orgId, 2026, `R${RUN_ID}Retry`);
}, 180_000);

afterAll(async () => {
  const orgs = [
    adminA.orgId,
    adminB.orgId,
    approver.orgId,
    timeoutUser.orgId,
    retryUser.orgId,
  ];
  for (const orgId of orgs) {
    await forTenant(orgId, async (db) => {
      for (const table of [
        "reports",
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
});

describe("generate_sales_report Workflow", () => {
  it("reads a year in pages, weights the totals and publishes after admin approval", async () => {
    const prefix = prefixes.get(adminA.orgId)!;
    const reportId = await startReportAsync(adminA.token, 2025);

    const awaiting = await waitForReport(
      adminA.token,
      reportId,
      (status) => status.status === "awaiting_approval",
      45_000,
    );
    expect(awaiting.finished).toBe(false);
    expect(awaiting.refusalReason).toBeNull();
    expect(awaiting.summary).toMatchObject({
      year: 2025,
      orders: 3,
      lines: 105,
      totalRevenue: 2250,
      bestMonth: { month: "2025-02", revenue: 1850, orders: 2 },
      topProduct: {
        product: `${prefix} Ink`,
        category: `${prefix} Ink`,
        units: 80,
        revenue: 1600,
      },
      topCustomer: {
        customer: `${prefix} Customer B`,
        city: "Lahore",
        orders: 1,
        revenue: 1600,
      },
    });
    expect(awaiting.report).toMatchObject({
      monthly: [
        { month: "2025-01", revenue: 400, orders: 1 },
        { month: "2025-02", revenue: 1850, orders: 2 },
      ],
      topProducts: [
        { product: `${prefix} Ink`, units: 80, revenue: 1600 },
        { product: `${prefix} Paper`, units: 65, revenue: 650 },
      ],
      topCustomers: [
        { customer: `${prefix} Customer B`, orders: 1, revenue: 1600 },
        { customer: `${prefix} Customer A`, orders: 2, revenue: 650 },
      ],
      productCount: 2,
      customerCount: 2,
    });

    // Check the status text tells the model how to finish the job.
    const statusReply = await callTool(
      "get_report_status",
      { reportId },
      adminA.token,
    );
    expect(statusReply.result?.content?.[0]?.text).toMatch(/awaiting_approval/i);
    expect(statusReply.result?.content?.[0]?.text).toMatch(/approve_report/i);
    expect(statusReply.result?.content?.[0]?.text).toMatch(/Summary: revenue 2250\.00/i);

    const approved = await callTool(
      "approve_report",
      { reportId },
      adminA.token,
    );
    expect(expectOk(approved)).toEqual({
      reportId,
      status: "approval_sent",
    });

    const published = await waitForReport(
      adminA.token,
      reportId,
      (status) => status.status === "published",
    );
    expect(published).toMatchObject({
      reportId,
      status: "published",
      finished: true,
      refusalReason: null,
      approvedBy: adminA.userId,
    });
    expect(published.publishedAt).toBeTruthy();
    expect(published.summary).toMatchObject({ totalRevenue: 2250, lines: 105 });

    // A second approval after publishing is refused and changes nothing.
    const again = await callTool("approve_report", { reportId }, adminA.token);
    expect(again.result?.isError).toBe(true);
    expect(again.result?.content?.[0]?.text).toMatch(/already published/i);
    expect(await reportsCount(adminA.orgId, reportId)).toBe(1);
  }, 90_000);

  it("refuses another company's run and refuses approval by a non-admin", async () => {
    const reportId = await startReportAsync(adminA.token, 2025);
    await waitForReport(
      adminA.token,
      reportId,
      (status) => status.status === "awaiting_approval",
      45_000,
    );

    // Another company cannot read the status or approve the report.
    const peek = await callTool(
      "get_report_status",
      { reportId },
      adminB.token,
    );
    expect(peek.result?.isError).toBe(true);
    expect(peek.result?.content?.[0]?.text).toMatch(/no report with that id/i);

    const foreignApproval = await callTool(
      "approve_report",
      { reportId },
      adminB.token,
    );
    expect(foreignApproval.result?.isError).toBe(true);
    expect(foreignApproval.result?.content?.[0]?.text).toMatch(
      /no report with that id was found in this company/i,
    );

    // In the same company, a report belongs to its starter, and only an admin
    // can approve one.
    const memberPeek = await callTool(
      "get_report_status",
      { reportId },
      memberATokenInCompanyA,
    );
    expect(memberPeek.result?.isError).toBe(true);

    const memberApproval = await callTool(
      "approve_report",
      { reportId },
      memberATokenInCompanyA,
    );
    expect(memberApproval.result?.isError).toBe(true);
    expect(memberApproval.result?.content?.[0]?.text).toMatch(/only an admin/i);

    // The report is still waiting, and its own admin can still approve it.
    const stillWaiting = await waitForReport(
      adminA.token,
      reportId,
      (status) => status.status === "awaiting_approval",
    );
    expect(stillWaiting.approvedBy).toBeNull();

    expectOk(await callTool("approve_report", { reportId }, adminA.token));
    const published = await waitForReport(
      adminA.token,
      reportId,
      (status) => status.status === "published",
    );
    expect(published.approvedBy).toBe(adminA.userId);
  }, 120_000);

  it("retries failed steps without duplicating the report", async () => {
    const prefix = prefixes.get(retryUser.orgId)!;
    const introspector = await introspectWorkflow(env.REPORT_WORKFLOW);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError(
          { name: "read orders page 1" },
          new Error("transient read failure"),
          1,
        );
        await m.mockStepError(
          { name: "save report" },
          new Error("transient save failure"),
          1,
        );
      });

      const reportId = await startReportAsync(retryUser.token, 2026);
      const awaiting = await waitForReport(
        retryUser.token,
        reportId,
        (status) => status.status === "awaiting_approval",
      );
      expect(awaiting.summary).toMatchObject({
        year: 2026,
        orders: 2,
        lines: 3,
        totalRevenue: 50,
        topProduct: { product: `${prefix} Paper`, units: 5, revenue: 50 },
      });
      expect(await reportsCount(retryUser.orgId, reportId)).toBe(1);

      const instances = await introspector.get();
      expect(instances).toHaveLength(1);
      const readResult = await instances[0]!.waitForStepResult({
        name: "read orders page 1",
      });
      expect(readResult).toMatchObject({ done: true });

      expectOk(await callTool("approve_report", { reportId }, retryUser.token));
      const published = await waitForReport(
        retryUser.token,
        reportId,
        (status) => status.status === "published",
      );
      expect(published.summary).toMatchObject({ totalRevenue: 50, lines: 3 });
      expect(await reportsCount(retryUser.orgId)).toBe(1);
    } finally {
      await introspector.dispose();
    }
  }, 90_000);

  it("ends as refused when no admin approves before the timeout", async () => {
    const introspector = await introspectWorkflow(env.REPORT_WORKFLOW);
    try {
      await introspector.modifyAll(async (m) => {
        await m.forceEventTimeout({ name: "wait for manager approval" });
      });

      const reportId = await startReportAsync(timeoutUser.token, 2026);
      const instances = await introspector.get();
      expect(instances).toHaveLength(1);
      await instances[0]!.waitForStatus("complete");

      const refused = await waitForReport(
        timeoutUser.token,
        reportId,
        (status) => status.finished,
      );
      expect(refused).toMatchObject({
        status: "refused",
        finished: true,
        approvedBy: null,
        publishedAt: null,
        workflowStatus: "complete",
      });
      expect(refused.refusalReason).toMatch(/no admin approved the report/i);
      expect(refused.refusalReason).toMatch(/24 hours/i);
    } finally {
      await introspector.dispose();
    }
  }, 90_000);

  it("refuses publication when the approver is demoted between approval and publish", async () => {
    const introspector = await introspectWorkflow(env.REPORT_WORKFLOW);
    try {
      // Hold the first publish attempt so the approval is sent while the
      // approver is still an admin, then demote the approver before the retry
      // reaches the authority check.
      await introspector.modifyAll(async (m) => {
        await m.mockStepError(
          { name: "publish report" },
          new Error("hold the publish step for the authority test"),
          1,
        );
      });

      const reportId = await startReportAsync(starterTokenInCompanyC, 2026);
      await waitForReport(
        starterTokenInCompanyC,
        reportId,
        (status) => status.status === "awaiting_approval",
      );

      const approved = await callTool(
        "approve_report",
        { reportId },
        approver.token,
      );
      expect(expectOk(approved)).toEqual({
        reportId,
        status: "approval_sent",
      });

      await env.AUTH_DB.prepare(
        `update member set role = 'member' where organizationId = ?1 and userId = ?2`,
      )
        .bind(approver.orgId, approver.userId)
        .run();

      const refused = await waitForReport(
        starterTokenInCompanyC,
        reportId,
        (status) => status.finished,
        30_000,
      );
      expect(refused).toMatchObject({
        status: "refused",
        finished: true,
        approvedBy: null,
        publishedAt: null,
      });
      expect(refused.refusalReason).toMatch(/approver is no longer an admin/i);

      const instances = await introspector.get();
      expect(instances).toHaveLength(1);
      await instances[0]!.waitForStatus("complete");
      expect(await instances[0]!.getOutput()).toMatchObject({
        status: "refused",
      });

      // The refused report stays refused and cannot be published later.
      const retryApproval = await callTool(
        "approve_report",
        { reportId },
        approver.token,
      );
      expect(retryApproval.result?.isError).toBe(true);
    } finally {
      await introspector.dispose();
    }
  }, 90_000);
});
