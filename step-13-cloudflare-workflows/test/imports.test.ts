import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { applyAuthSchema } from "./schema";
import worker from "../src/index";
import { auth, mcpResource } from "../src/auth";
import { forTenant } from "../src/db";
import {
  IMPORT_DLQ_NAME,
  IMPORT_HEADER,
  IMPORT_QUEUE_NAME,
  consumeImportDeadLetterBatch,
  consumeImportQueueBatch,
  parseImportCsv,
  type ImportQueueMessage,
  type ImportStatusView,
} from "../src/imports";

/**
 * Bulk order imports (step 13).
 *
 * These tests use the real Worker, auth D1, local queue runtime and Neon
 * branch. They prove:
 * - the CSV shape and size limits are enforced before an import is created;
 * - only an admin can start an import;
 * - good rows are written while bad rows are recorded with reasons;
 * - redelivering the same message never writes a duplicate order;
 * - removing or demoting the user mid-import refuses the remaining batches;
 * - the dead-letter consumer fails the remaining rows so the import finishes;
 * - one company's message or status call cannot touch another company.
 */

const PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost:5173";
const RUN_ID = crypto.randomUUID().slice(0, 8);

const CUSTOMER = "Import Customer";
const PRODUCT = "Import Widget";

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

let admin: Account;
let member: Account;
let memberTokenInAdminCompany: string;
let other: Account;
let removedAdmin: Account;
let demotedAdmin: Account;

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

async function seedCatalogue(orgId: string, productName = PRODUCT): Promise<void> {
  await forTenant(orgId, async (db) => {
    await db.query(
      `insert into customers (org_id, name, email, city)
       values ($1, $2, $3, $4)`,
      [orgId, CUSTOMER, `import-customer-${RUN_ID}-${orgId.slice(0, 8)}@test.test`, "Karachi"],
    );
    const category = await db.query<{ category_id: string }>(
      `insert into categories (org_id, name) values ($1, $2) returning category_id`,
      [orgId, "Import Goods"],
    );
    await db.query(
      `insert into products (org_id, name, category_id, list_price)
       values ($1, $2, $3, $4)`,
      [orgId, productName, category.rows[0]!.category_id, 20],
    );
  });
}

function csvWith(rows: string[]): string {
  return [IMPORT_HEADER, ...rows].join("\n");
}

function validCsv(prefix: string, count: number): string {
  const rows: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const day = String((index % 28) + 1).padStart(2, "0");
    rows.push(`${prefix}-${index + 1},2026-01-${day},${CUSTOMER},${PRODUCT},1`);
  }
  return csvWith(rows);
}

function statusFrom(reply: JsonRpcReply): ImportStatusView {
  expect(reply.result?.isError, reply.result?.content?.[0]?.text).toBeFalsy();
  return reply.result?.structuredContent as unknown as ImportStatusView;
}

function importIdFrom(reply: JsonRpcReply): string {
  expect(reply.result?.isError, reply.result?.content?.[0]?.text).toBeFalsy();
  return (reply.result?.structuredContent as unknown as { importId: string }).importId;
}

async function waitForImport(
  token: string,
  importId: string,
  timeoutMs = 30_000,
): Promise<ImportStatusView> {
  const started = Date.now();
  for (;;) {
    const status = statusFrom(await callTool("get_import_status", { importId }, token));
    if (status.finished) return status;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`import did not finish in time: ${JSON.stringify(status)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function messageBatch(queue: string, bodies: unknown[]): MessageBatch<unknown> {
  return {
    queue,
    messages: bodies.map((body, index) => ({
      id: `test-message-${index}`,
      timestamp: new Date(),
      body,
      attempts: 1,
      ack() {},
      retry() {},
    })),
    metadata: { metrics: { backlogCount: bodies.length, backlogBytes: 0 } },
    retryAll() {},
    ackAll() {},
  } as unknown as MessageBatch<unknown>;
}

async function runQueue(queue: string, bodies: ImportQueueMessage[]): Promise<void> {
  const batch = messageBatch(queue, bodies);
  if (queue === IMPORT_DLQ_NAME) {
    await worker.queue!(batch, {} as Env, {} as ExecutionContext);
    return;
  }
  await worker.queue!(batch, {} as Env, {} as ExecutionContext);
}

async function createManualImport(
  orgId: string,
  userId: string,
  csv: string,
): Promise<{ importId: string; message: ImportQueueMessage }> {
  const rows = parseImportCsv(csv);
  const importId = crypto.randomUUID();
  await forTenant(orgId, async (db) => {
    await db.query(
      `insert into imports (org_id, import_id, user_id, row_count, status)
       values ($1, $2, $3, $4, 'queued')`,
      [orgId, importId, userId, rows.length],
    );
    await db.query(
      `insert into import_rows (org_id, import_id, row_no, status)
       select $1, $2, row_no, 'pending' from unnest($3::int[]) as row_no`,
      [orgId, importId, rows.map((row) => row.rowNo)],
    );
  });

  return {
    importId,
    message: {
      envelope: { orgId, userId, requestId: crypto.randomUUID() },
      importId,
      rows,
    },
  };
}

async function importRecord(orgId: string, importId: string) {
  return await forTenant(orgId, async (db) => {
    const record = await db.query<{
      status: string;
      refusal_reason: string | null;
    }>(`select status, refusal_reason from imports where org_id = $1 and import_id = $2`, [
      orgId,
      importId,
    ]);
    const rows = await db.query<{ row_no: number; status: string; reason: string | null }>(
      `select row_no, status, reason
         from import_rows
        where org_id = $1 and import_id = $2
        order by row_no`,
      [orgId, importId],
    );
    return { import: record.rows[0], rows: rows.rows };
  });
}

async function orderCount(orgId: string, orderNumber: string): Promise<number> {
  return await forTenant(orgId, async (db) => {
    const result = await db.query<{ count: number }>(
      `select count(*)::int as count from orders where org_id = $1 and order_number = $2`,
      [orgId, orderNumber],
    );
    return Number(result.rows[0]?.count ?? 0);
  });
}

beforeAll(async () => {
  await applyAuthSchema(env.AUTH_DB);

  admin = await signUp(`import-admin-${RUN_ID}@test.test`, "Import Admin");
  member = await signUp(`import-member-${RUN_ID}@test.test`, "Import Member");
  other = await signUp(`import-other-${RUN_ID}@test.test`, "Import Other");
  removedAdmin = await signUp(`import-removed-${RUN_ID}@test.test`, "Removed Admin");
  demotedAdmin = await signUp(`import-demoted-${RUN_ID}@test.test`, "Demoted Admin");

  const now = new Date().toISOString();
  await env.AUTH_DB.prepare(
    `insert into member (id, organizationId, userId, role, createdAt)
     values (?1, ?2, ?3, 'member', ?4)`,
  )
    .bind(crypto.randomUUID(), admin.orgId, member.userId, now)
    .run();
  memberTokenInAdminCompany = await mintToken(member.userId, admin.orgId);

  await seedCatalogue(admin.orgId);
  await seedCatalogue(other.orgId, "Other Widget");
  await seedCatalogue(removedAdmin.orgId);
  await seedCatalogue(demotedAdmin.orgId);
}, 120_000);

afterAll(async () => {
  for (const orgId of [admin.orgId, other.orgId, removedAdmin.orgId, demotedAdmin.orgId]) {
    await forTenant(orgId, async (db) => {
      for (const table of [
        "import_rows",
        "imports",
        "order_items",
        "orders",
        "products",
        "categories",
        "customers",
        "company_settings",
      ]) {
        await db.query(`delete from ${table} where org_id = $1`, [orgId]);
      }
    }).catch(() => {});
  }
}, 120_000);

describe("CSV import parsing", () => {
  it("enforces the header, size and row limits before creating an import", () => {
    expect(() => parseImportCsv("")).toThrow(/empty/i);
    expect(() => parseImportCsv("id,date\n1,2026-01-01")).toThrow(/header must be exactly/i);
    expect(() => parseImportCsv(`${IMPORT_HEADER}\n`)).toThrow(/no data rows/i);
    expect(() => parseImportCsv(csvWith(Array.from({ length: 201 }, (_, i) => `A-${i},2026-01-01,${CUSTOMER},${PRODUCT},1`)))).toThrow(
      /201 data rows/i,
    );
    expect(() => parseImportCsv("x".repeat(50_001))).toThrow(/50,000 characters/i);
  });

  it("reads quoted fields with commas and keeps file line numbers", () => {
    const rows = parseImportCsv(
      csvWith([`A-1,2026-01-05,"Import Customer, Inc",${PRODUCT},2`]),
    );
    expect(rows).toEqual([
      {
        rowNo: 2,
        cells: ["A-1", "2026-01-05", "Import Customer, Inc", PRODUCT, "2"],
      },
    ]);
  });
});

describe("bulk order import through the queue", () => {
  it("only lets an admin start an import", async () => {
    const reply = await callTool(
      "bulk_import_orders",
      { csv: validCsv("MEMBER", 1) },
      memberTokenInAdminCompany,
    );
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toMatch(/only an admin/i);

    const count = await forTenant(admin.orgId, async (db) => {
      const result = await db.query<{ count: number }>(
        `select count(*)::int as count from imports where org_id = $1`,
        [admin.orgId],
      );
      return Number(result.rows[0]?.count ?? 0);
    });
    expect(count).toBe(0);
  });

  it("writes good rows, reports bad rows with reasons, and finishes", async () => {
    const csv = csvWith([
      `IMP-A-1,2026-01-05,${CUSTOMER},${PRODUCT},2`,
      `IMP-A-2,2026-01-06,${CUSTOMER},Missing Product,1`,
      `IMP-A-3,2026-02-31,${CUSTOMER},${PRODUCT},1`,
      `IMP-A-4,2026-01-07,${CUSTOMER},${PRODUCT},3`,
    ]);

    const started = await callTool("bulk_import_orders", { csv }, admin.token);
    const importId = importIdFrom(started);
    const queued = started.result?.structuredContent as unknown as {
      rows: number;
      batches: number;
      status: string;
    };
    expect(queued).toMatchObject({ rows: 4, batches: 1, status: "queued" });

    const status = await waitForImport(admin.token, importId);
    expect(status).toMatchObject({
      importId,
      status: "completed",
      finished: true,
      totalRows: 4,
      done: 2,
      failed: 2,
      pending: 0,
      refusalReason: null,
      failedRowsTruncated: false,
    });
    expect(status.failedRows.map((row) => row.rowNo)).toEqual([3, 4]);
    expect(status.failedRows[0]!.reason).toMatch(/Missing Product/i);
    expect(status.failedRows[1]!.reason).toMatch(/not a real date/i);

    expect(await orderCount(admin.orgId, "IMP-A-1")).toBe(1);
    expect(await orderCount(admin.orgId, "IMP-A-4")).toBe(1);
    expect(await orderCount(admin.orgId, "IMP-A-2")).toBe(0);
    expect(await orderCount(admin.orgId, "IMP-A-3")).toBe(0);
  }, 60_000);

  it("never creates a duplicate order when the same message arrives twice", async () => {
    const csv = csvWith([`IMP-DUP-1,2026-01-08,${CUSTOMER},${PRODUCT},4`]);
    const started = await callTool("bulk_import_orders", { csv }, admin.token);
    const importId = importIdFrom(started);
    await waitForImport(admin.token, importId);
    expect(await orderCount(admin.orgId, "IMP-DUP-1")).toBe(1);

    const duplicate: ImportQueueMessage = {
      envelope: { orgId: admin.orgId, userId: admin.userId, requestId: "duplicate-check" },
      importId,
      rows: parseImportCsv(csv),
    };
    await consumeImportQueueBatch(messageBatch(IMPORT_QUEUE_NAME, [duplicate]));

    expect(await orderCount(admin.orgId, "IMP-DUP-1")).toBe(1);
    const status = statusFrom(await callTool("get_import_status", { importId }, admin.token));
    expect(status).toMatchObject({ done: 1, failed: 0, pending: 0, finished: true });
  }, 60_000);

  it("keeps imports private to their own user and company", async () => {
    const otherCsv = csvWith([`OTHER-1,2026-01-09,${CUSTOMER},Other Widget,1`]);
    const otherStarted = await callTool("bulk_import_orders", { csv: otherCsv }, other.token);
    const otherImportId = importIdFrom(otherStarted);
    await waitForImport(other.token, otherImportId);

    const peek = await callTool("get_import_status", { importId: otherImportId }, admin.token);
    expect(peek.result?.isError).toBe(true);
    expect(peek.result?.content?.[0]?.text).toMatch(/no import with that id/i);

    // A forged message with admin's envelope naming another company's import
    // must not write anything or change the other company's import.
    const forgedCsv = csvWith([`FORGED-1,2026-01-10,${CUSTOMER},${PRODUCT},1`]);
    const forged = await createManualImport(admin.orgId, admin.userId, forgedCsv);
    // Point it at the other company's import instead of our fixture import.
    await forTenant(admin.orgId, async (db) => {
      await db.query(`delete from imports where org_id = $1 and import_id = $2`, [
        admin.orgId,
        forged.importId,
      ]);
    });
    await consumeImportQueueBatch(
      messageBatch(IMPORT_QUEUE_NAME, [
        {
          envelope: { orgId: admin.orgId, userId: admin.userId, requestId: "forged" },
          importId: otherImportId,
          rows: parseImportCsv(forgedCsv),
        },
      ]),
    );

    expect(await orderCount(admin.orgId, "FORGED-1")).toBe(0);
    expect(await orderCount(other.orgId, "FORGED-1")).toBe(0);
    const otherRecord = await importRecord(other.orgId, otherImportId);
    expect(otherRecord.import?.status).toBe("completed");
    expect(await orderCount(other.orgId, "OTHER-1")).toBe(1);
  }, 60_000);
});

describe("authority, retries and the dead-letter queue", () => {
  it("refuses the remaining batches when the admin is removed mid-import", async () => {
    const csv = validCsv("MID", 51);
    const { importId, message } = await createManualImport(
      removedAdmin.orgId,
      removedAdmin.userId,
      csv,
    );
    // The import has 51 rows. Process one row first so the import is still in
    // progress, then remove the user before the remaining rows arrive.
    const rows = message.rows;
    expect(rows).toHaveLength(51);
    const firstBatch: ImportQueueMessage = { ...message, rows: rows.slice(0, 1) };
    const restBatch: ImportQueueMessage = { ...message, rows: rows.slice(1) };

    await consumeImportQueueBatch(messageBatch(IMPORT_QUEUE_NAME, [firstBatch]));
    expect(await orderCount(removedAdmin.orgId, "MID-1")).toBe(1);
    expect((await importRecord(removedAdmin.orgId, importId)).import?.status).toBe("processing");

    await env.AUTH_DB.prepare(
      `delete from member where organizationId = ?1 and userId = ?2`,
    )
      .bind(removedAdmin.orgId, removedAdmin.userId)
      .run();

    await consumeImportQueueBatch(messageBatch(IMPORT_QUEUE_NAME, [restBatch]));

    expect(await orderCount(removedAdmin.orgId, "MID-2")).toBe(0);
    expect(await orderCount(removedAdmin.orgId, "MID-51")).toBe(0);
    const result = await importRecord(removedAdmin.orgId, importId);
    expect(result.import?.status).toBe("refused");
    expect(result.import?.refusal_reason).toMatch(/no longer a member/i);
    expect(result.rows.filter((row) => row.status === "done")).toHaveLength(1);
    expect(result.rows.filter((row) => row.status === "failed")).toHaveLength(50);
    expect(result.rows.find((row) => row.row_no === 3)?.status).toBe("failed");
    expect(result.rows.find((row) => row.row_no === 3)?.reason).toMatch(/Import refused/i);
  }, 120_000);

  it("refuses a second batch when the admin is demoted mid-import", async () => {
    const csv = validCsv("DEMOTE", 2);
    const { importId, message } = await createManualImport(
      demotedAdmin.orgId,
      demotedAdmin.userId,
      csv,
    );

    await consumeImportQueueBatch(messageBatch(IMPORT_QUEUE_NAME, [message]));
    expect(await orderCount(demotedAdmin.orgId, "DEMOTE-1")).toBe(1);
    expect(await orderCount(demotedAdmin.orgId, "DEMOTE-2")).toBe(1);
    // Nothing left pending, so start a second import to test the role check
    // while work is still queued.
    const next = await createManualImport(
      demotedAdmin.orgId,
      demotedAdmin.userId,
      validCsv("DEMOTE-NEXT", 1),
    );
    await env.AUTH_DB.prepare(
      `update member set role = 'member' where organizationId = ?1 and userId = ?2`,
    )
      .bind(demotedAdmin.orgId, demotedAdmin.userId)
      .run();

    await consumeImportQueueBatch(messageBatch(IMPORT_QUEUE_NAME, [next.message]));

    expect(await orderCount(demotedAdmin.orgId, "DEMOTE-NEXT-1")).toBe(0);
    const result = await importRecord(demotedAdmin.orgId, next.importId);
    expect(result.import?.status).toBe("refused");
    expect(result.import?.refusal_reason).toMatch(/no longer an admin/i);
    expect(result.rows[0]?.status).toBe("failed");
    // The earlier finished import is untouched.
    expect((await importRecord(demotedAdmin.orgId, importId)).import?.status).toBe("completed");
  }, 60_000);

  it("marks rows failed in the dead-letter consumer so the import finishes", async () => {
    const csv = validCsv("DLQ", 2);
    const { importId, message } = await createManualImport(admin.orgId, admin.userId, csv);

    await consumeImportDeadLetterBatch(messageBatch(IMPORT_DLQ_NAME, [message]));

    const result = await importRecord(admin.orgId, importId);
    expect(result.import?.status).toBe("completed");
    expect(result.rows.every((row) => row.status === "failed")).toBe(true);
    expect(result.rows[0]?.reason).toMatch(/after several retries/i);
    expect(await orderCount(admin.orgId, "DLQ-1")).toBe(0);

    const status = statusFrom(await callTool("get_import_status", { importId }, admin.token));
    expect(status).toMatchObject({ status: "completed", finished: true, failed: 2, pending: 0 });
  }, 60_000);
});
