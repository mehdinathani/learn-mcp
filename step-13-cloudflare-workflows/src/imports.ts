import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant, type PgClient } from "./db";
import { OrderInputError, createOrder, isIsoDate } from "./orders";
import {
  resolveTenant,
  resolveTenantStorage,
  tenantEnvelope,
  type Tenant,
  type TenantEnvelope,
  type TenantStorage,
} from "./tenant";

/**
 * Bulk order imports through Cloudflare Queues (step 13).
 *
 * The tool is the producer: it validates the CSV's shape, records the import
 * and its rows in Neon, sends one message per batch of 50 rows, and returns
 * the import ID without waiting for the orders to be written.
 *
 * The same Worker is the consumer. It treats every message as untrusted input:
 * the company and user come only from the tenant envelope, the user's current
 * membership and admin role are re-checked in D1, and the import must belong to
 * that company. A repeated delivery finds each row already `done` or `failed`
 * and does nothing, so "at least once" delivery never creates a duplicate
 * order.
 */

export const IMPORT_QUEUE_NAME = "learn-mcp-step-13-order-imports";
export const IMPORT_DLQ_NAME = "learn-mcp-step-13-order-imports-dlq";

export const MAX_IMPORT_CSV_CHARS = 50_000;
export const MAX_IMPORT_ROWS = 200;
export const IMPORT_BATCH_SIZE = 50;
export const MAX_IMPORT_FAILURES_SHOWN = 20;

export const IMPORT_COLUMNS = [
  "order_number",
  "ordered_on",
  "customer",
  "product",
  "quantity",
] as const;
export const IMPORT_HEADER = IMPORT_COLUMNS.join(",");

export const IMPORT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ORDER_NUMBER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const MAX_IMPORT_QUANTITY = 100_000;
const MAX_IMPORT_FIELD_LENGTH = 200;

export type ImportStatus = "queued" | "processing" | "completed" | "refused";

export type ImportRowMessage = {
  rowNo: number;
  /** The raw CSV fields, validated by the consumer rather than trusted. */
  cells: string[];
};

export type ImportQueueMessage = {
  envelope: TenantEnvelope;
  importId: string;
  rows: ImportRowMessage[];
};

export type BulkImportResult = {
  importId: string;
  status: "queued";
  rows: number;
  batches: number;
};

export type ImportStatusView = {
  importId: string;
  status: ImportStatus;
  finished: boolean;
  totalRows: number;
  done: number;
  failed: number;
  pending: number;
  refusalReason: string | null;
  failedRows: { rowNo: number; reason: string }[];
  failedRowsTruncated: boolean;
};

/** A recoverable problem the model can explain to the user. */
export class ImportInputError extends Error {}

const messageSchema = z.object({
  envelope: z.object({
    orgId: z.string().min(1).max(100),
    userId: z.string().min(1).max(200),
    requestId: z.string().min(1).max(200),
  }),
  importId: z.string().regex(IMPORT_ID_PATTERN),
  rows: z
    .array(
      z.object({
        rowNo: z.number().int().positive(),
        cells: z.array(z.string()).max(50),
      }),
    )
    .min(1)
    .max(IMPORT_BATCH_SIZE),
});

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  let atFieldStart = true;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;

    if (inQuotes) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
      continue;
    }

    if (char === ",") {
      cells.push(current);
      current = "";
      atFieldStart = true;
    } else if (char === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
    } else {
      current += char;
      atFieldStart = false;
    }
  }

  if (inQuotes) {
    throw new Error("unclosed quote");
  }

  cells.push(current);
  return cells;
}

/**
 * Checks the CSV's size, header and syntax, and returns its data rows. Row
 * numbers are line numbers in the file: the header is line 1, so the first
 * data row is row 2, which is what a person sees when correcting the file.
 */
export function parseImportCsv(csv: string): ImportRowMessage[] {
  if (csv.length > MAX_IMPORT_CSV_CHARS) {
    throw new ImportInputError(
      `The CSV is ${csv.length.toLocaleString()} characters; the limit is ` +
        `${MAX_IMPORT_CSV_CHARS.toLocaleString()} characters. Split it into smaller files and import them one at a time.`,
    );
  }

  const text = csv.startsWith("\uFEFF") ? csv.slice(1) : csv;
  const lines = text.split(/\r\n|\n|\r/);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
    lines.pop();
  }

  if (lines.length === 0) {
    throw new ImportInputError(`The CSV is empty. Include the header: ${IMPORT_HEADER}.`);
  }

  let header: string[];
  try {
    header = parseCsvLine(lines[0]!);
  } catch {
    throw new ImportInputError("Line 1 has an unclosed quote, so the CSV header cannot be read.");
  }

  const normalisedHeader = header.map((name) => name.trim());
  if (
    normalisedHeader.length !== IMPORT_COLUMNS.length ||
    normalisedHeader.some((name, index) => name !== IMPORT_COLUMNS[index])
  ) {
    throw new ImportInputError(
      `The CSV header must be exactly: ${IMPORT_HEADER}. Found: ${normalisedHeader.join(",") || "(empty)"}.`,
    );
  }

  const dataLines = lines.slice(1);
  if (dataLines.length === 0) {
    throw new ImportInputError(
      `The CSV has a header but no data rows. Add at least one row after ${IMPORT_HEADER}.`,
    );
  }
  if (dataLines.length > MAX_IMPORT_ROWS) {
    throw new ImportInputError(
      `The CSV has ${dataLines.length} data rows; the limit is ${MAX_IMPORT_ROWS} data rows. ` +
        "Split it into smaller files and import them one at a time.",
    );
  }

  const rows: ImportRowMessage[] = [];
  for (let index = 0; index < dataLines.length; index += 1) {
    const rowNo = index + 2;
    const line = dataLines[index]!;
    try {
      rows.push({ rowNo, cells: parseCsvLine(line) });
    } catch {
      throw new ImportInputError(
        `Row ${rowNo} has an unclosed quote, so the CSV cannot be split into fields. Fix that line and try again.`,
      );
    }
  }

  return rows;
}

function validRow(
  cells: string[],
):
  | {
      ok: true;
      value: {
        orderNumber: string;
        orderedOn: string;
        customer: string;
        product: string;
        quantity: number;
      };
    }
  | { ok: false; reason: string } {
  if (cells.length !== IMPORT_COLUMNS.length) {
    return {
      ok: false,
      reason: `Expected ${IMPORT_COLUMNS.length} columns (${IMPORT_HEADER}), found ${cells.length}.`,
    };
  }

  const [orderNumber, orderedOn, customer, product, quantityText] = cells.map((cell) =>
    cell.trim(),
  ) as [string, string, string, string, string];

  if (!orderNumber) return { ok: false, reason: "Order number is blank." };
  if (!ORDER_NUMBER_PATTERN.test(orderNumber)) {
    return {
      ok: false,
      reason:
        "Order number must be 1 to 40 characters: letters, digits, hyphens or underscores, starting with a letter or digit.",
    };
  }

  if (!orderedOn) return { ok: false, reason: "Order date is blank." };
  if (!isIsoDate(orderedOn)) {
    return { ok: false, reason: `Order date "${orderedOn}" is not a real date in YYYY-MM-DD form.` };
  }

  if (!customer) return { ok: false, reason: "Customer name is blank." };
  if (customer.length > MAX_IMPORT_FIELD_LENGTH) {
    return {
      ok: false,
      reason: `Customer name is longer than ${MAX_IMPORT_FIELD_LENGTH} characters.`,
    };
  }

  if (!product) return { ok: false, reason: "Product name is blank." };
  if (product.length > MAX_IMPORT_FIELD_LENGTH) {
    return {
      ok: false,
      reason: `Product name is longer than ${MAX_IMPORT_FIELD_LENGTH} characters.`,
    };
  }

  if (!/^\d+$/.test(quantityText)) {
    return { ok: false, reason: `Quantity "${quantityText}" is not a whole number.` };
  }
  const quantity = Number(quantityText);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_IMPORT_QUANTITY) {
    return {
      ok: false,
      reason: `Quantity must be a whole number from 1 to ${MAX_IMPORT_QUANTITY}.`,
    };
  }

  return {
    ok: true,
    value: { orderNumber, orderedOn, customer, product, quantity },
  };
}

function truncateReason(reason: string): string {
  return reason.length > 500 ? `${reason.slice(0, 497)}...` : reason;
}

async function markRowFailed(
  db: PgClient,
  orgId: string,
  importId: string,
  rowNo: number,
  reason: string,
): Promise<void> {
  await db.query(
    `update import_rows
        set status = 'failed', reason = $4, updated_at = now()
      where org_id = $1 and import_id = $2 and row_no = $3 and status = 'pending'`,
    [orgId, importId, rowNo, truncateReason(reason)],
  );
}

/**
 * Writes one import and all its pending row records. The rows are inserted in
 * the same transaction as the import, so the status tool can count every row
 * before the first queue message is consumed.
 */
export async function startOrderImport(tenant: Tenant, csv: string): Promise<BulkImportResult> {
  const rows = parseImportCsv(csv);
  const importId = crypto.randomUUID();
  const envelope = tenantEnvelope(tenant);

  await forTenant(tenant, async (db) => {
    await db.query(
      `insert into imports (org_id, import_id, user_id, row_count, status)
       values ($1, $2, $3, $4, 'queued')`,
      [tenant.orgId, importId, tenant.userId, rows.length],
    );
    await db.query(
      `insert into import_rows (org_id, import_id, row_no, status)
       select $1, $2, row_no, 'pending'
         from unnest($3::int[]) as row_no`,
      [tenant.orgId, importId, rows.map((row) => row.rowNo)],
    );
  });

  const messages: ImportQueueMessage[] = [];
  for (let start = 0; start < rows.length; start += IMPORT_BATCH_SIZE) {
    messages.push({
      envelope,
      importId,
      rows: rows.slice(start, start + IMPORT_BATCH_SIZE),
    });
  }

  try {
    await env.IMPORT_QUEUE.sendBatch(messages.map((body) => ({ body })));
  } catch (error) {
    console.error("import queue send failed:", (error as Error).name);
    const reason =
      "The import queue did not accept the batches, so no rows were processed. Try again shortly.";
    await refuseImport(tenant, importId, reason).catch((refusalError: unknown) => {
      console.error("could not record refused import:", (refusalError as Error).name);
    });
    throw new ImportInputError(
      "The import could not be queued, so no orders were written. Tell the user to try again shortly.",
    );
  }

  return {
    importId,
    status: "queued",
    rows: rows.length,
    batches: messages.length,
  };
}

async function checkImportAuthority(envelope: TenantEnvelope): Promise<
  | { allowed: true; tenant: Tenant }
  | { allowed: false; storage: TenantStorage; reason: string }
> {
  const tenant = await resolveTenant(envelope.userId, envelope.orgId);
  if (tenant && tenant.role === "admin") {
    return { allowed: true, tenant };
  }

  const storage = tenant ?? (await resolveTenantStorage(envelope.orgId));
  const reason = tenant
    ? "The user who started this import is no longer an admin of this company."
    : "The user who started this import is no longer a member of this company.";

  return { allowed: false, storage, reason };
}

async function refuseImport(
  storage: TenantStorage,
  importId: string,
  reason: string,
): Promise<void> {
  await forTenant(storage, async (db) => {
    const existing = await db.query<{ status: ImportStatus; refusal_reason: string | null }>(
      `select status, refusal_reason
         from imports
        where org_id = $1 and import_id = $2
        for update`,
      [storage.orgId, importId],
    );
    const record = existing.rows[0];
    if (!record || record.status === "completed") return;

    const refusalReason =
      record.status === "refused"
        ? (record.refusal_reason ?? reason)
        : truncateReason(reason);

    if (record.status !== "refused") {
      await db.query(
        `update imports
            set status = 'refused', refusal_reason = $3, updated_at = now()
          where org_id = $1 and import_id = $2`,
        [storage.orgId, importId, refusalReason],
      );
    }

    const rowReason = `Import refused: ${refusalReason}`;
    await db.query(
      `update import_rows
          set status = 'failed', reason = $3, updated_at = now()
        where org_id = $1 and import_id = $2 and status = 'pending'`,
      [storage.orgId, importId, truncateReason(rowReason)],
    );
  });
}

async function processImportRow(
  db: PgClient,
  orgId: string,
  importId: string,
  row: ImportRowMessage,
): Promise<void> {
  const existing = await db.query<{ status: string }>(
    `select status
       from import_rows
      where org_id = $1 and import_id = $2 and row_no = $3
      for update`,
    [orgId, importId, row.rowNo],
  );
  const record = existing.rows[0];
  if (!record) {
    console.error("import row skipped: row not found for import");
    return;
  }
  // A retried message finds terminal rows already recorded and leaves them
  // alone. Because the order write and this update share one transaction, a
  // crash cannot leave a written order marked pending.
  if (record.status !== "pending") return;

  const parsed = validRow(row.cells);
  if (!parsed.ok) {
    await markRowFailed(db, orgId, importId, row.rowNo, parsed.reason);
    return;
  }

  await db.query("savepoint import_row");
  try {
    await createOrder(db, orgId, {
      orderNumber: parsed.value.orderNumber,
      orderedOn: parsed.value.orderedOn,
      customer: parsed.value.customer,
      lines: [{ product: parsed.value.product, quantity: parsed.value.quantity }],
    });
    await db.query("release savepoint import_row");
  } catch (error) {
    await db.query("rollback to savepoint import_row");
    await db.query("release savepoint import_row");

    if (error instanceof OrderInputError) {
      await markRowFailed(db, orgId, importId, row.rowNo, error.message);
      return;
    }
    if ((error as { code?: unknown }).code === "23505") {
      await markRowFailed(
        db,
        orgId,
        importId,
        row.rowNo,
        `Order number "${parsed.value.orderNumber}" already exists in this company.`,
      );
      return;
    }
    // A connection failure, timeout or unexpected database error rolls back the
    // whole message transaction and is thrown for Cloudflare to retry.
    throw error;
  }

  await db.query(
    `update import_rows
        set status = 'done', reason = null, updated_at = now()
      where org_id = $1 and import_id = $2 and row_no = $3`,
    [orgId, importId, row.rowNo],
  );
}

async function consumeImportMessage(message: ImportQueueMessage): Promise<void> {
  const { envelope, importId, rows } = message;
  const authority = await checkImportAuthority(envelope);

  if (!authority.allowed) {
    await refuseImport(authority.storage, importId, authority.reason);
    return;
  }

  const tenant = authority.tenant;

  await forTenant(tenant, async (db) => {
    const found = await db.query<{ status: ImportStatus; refusal_reason: string | null }>(
      `select status, refusal_reason
         from imports
        where org_id = $1 and import_id = $2
        for update`,
      [tenant.orgId, importId],
    );
    const record = found.rows[0];
    if (!record) {
      // The import is missing or belongs to another company. RLS hides it too.
      console.error("import message skipped: import not found for company");
      return;
    }

    if (record.status === "refused") {
      const refusal = record.refusal_reason ?? "The import was refused.";
      await db.query(
        `update import_rows
            set status = 'failed', reason = $3, updated_at = now()
          where org_id = $1 and import_id = $2 and status = 'pending'`,
        [tenant.orgId, importId, truncateReason(`Import refused: ${refusal}`)],
      );
      return;
    }

    if (record.status === "completed") return;

    if (record.status === "queued") {
      await db.query(
        `update imports
            set status = 'processing', updated_at = now()
          where org_id = $1 and import_id = $2`,
        [tenant.orgId, importId],
      );
    }

    for (const row of rows) {
      await processImportRow(db, tenant.orgId, importId, row);
    }

    const remaining = await db.query<{ pending: number }>(
      `select count(*)::int as pending
         from import_rows
        where org_id = $1 and import_id = $2 and status = 'pending'`,
      [tenant.orgId, importId],
    );
    if (Number(remaining.rows[0]?.pending ?? 0) === 0) {
      await db.query(
        `update imports
            set status = 'completed', updated_at = now()
          where org_id = $1 and import_id = $2 and status = 'processing'`,
        [tenant.orgId, importId],
      );
    }
  });
}

/**
 * Main queue consumer. A batch is acknowledged when this function returns.
 * Row-level problems are recorded and acknowledged; only a transient failure
 * (database unavailable, timeout) is thrown so Cloudflare retries the batch
 * and eventually sends it to the dead-letter queue.
 */
export async function consumeImportQueueBatch(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const parsed = messageSchema.safeParse(message.body);
    if (!parsed.success) {
      console.error("invalid import queue message skipped:", parsed.error.issues[0]?.path.join(".") ?? "shape");
      continue;
    }
    await consumeImportMessage(parsed.data);
  }
}

async function markDeadLetterMessage(message: ImportQueueMessage): Promise<void> {
  const { envelope, importId, rows } = message;
  const storage = await resolveTenantStorage(envelope.orgId);

  await forTenant(storage, async (db) => {
    const found = await db.query<{ status: ImportStatus }>(
      `select status
         from imports
        where org_id = $1 and import_id = $2
        for update`,
      [storage.orgId, importId],
    );
    const record = found.rows[0];
    if (!record || record.status === "completed" || record.status === "refused") return;

    const reason =
      "The import batch failed after several retries. Its rows were not written; try importing them again.";
    const rowNumbers = rows.map((row) => row.rowNo);

    await db.query(
      `update import_rows
          set status = 'failed', reason = $4, updated_at = now()
        where org_id = $1 and import_id = $2
          and status = 'pending' and row_no = any($3::int[])`,
      [storage.orgId, importId, rowNumbers, reason],
    );

    if (record.status === "queued") {
      await db.query(
        `update imports
            set status = 'processing', updated_at = now()
          where org_id = $1 and import_id = $2`,
        [storage.orgId, importId],
      );
    }

    const remaining = await db.query<{ pending: number }>(
      `select count(*)::int as pending
         from import_rows
        where org_id = $1 and import_id = $2 and status = 'pending'`,
      [storage.orgId, importId],
    );
    if (Number(remaining.rows[0]?.pending ?? 0) === 0) {
      await db.query(
        `update imports
            set status = 'completed', updated_at = now()
          where org_id = $1 and import_id = $2 and status = 'processing'`,
        [storage.orgId, importId],
      );
    }
  });
}

/**
 * Dead-letter consumer. Messages that exhausted their retries arrive here with
 * the same tenant envelope and row list. Their still-pending rows are marked
 * failed so the import finishes with a reason the user can act on, instead of
 * waiting forever.
 */
export async function consumeImportDeadLetterBatch(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const parsed = messageSchema.safeParse(message.body);
    if (!parsed.success) {
      console.error("invalid import dead-letter message skipped:", parsed.error.issues[0]?.path.join(".") ?? "shape");
      continue;
    }
    await markDeadLetterMessage(parsed.data);
  }
}

export async function getImportStatus(
  tenant: Tenant,
  importId: string,
): Promise<ImportStatusView | null> {
  return await forTenant(tenant, async (db) => {
    const found = await db.query<{
      status: ImportStatus;
      refusal_reason: string | null;
      row_count: number;
    }>(
      `select status, refusal_reason, row_count
         from imports
        where org_id = $1 and import_id = $2 and user_id = $3`,
      [tenant.orgId, importId, tenant.userId],
    );
    const record = found.rows[0];
    if (!record) return null;

    const counts = await db.query<{ status: string; count: number }>(
      `select status, count(*)::int as count
         from import_rows
        where org_id = $1 and import_id = $2
        group by status`,
      [tenant.orgId, importId],
    );
    const byStatus = new Map(counts.rows.map((row) => [row.status, Number(row.count)]));
    const done = byStatus.get("done") ?? 0;
    const failed = byStatus.get("failed") ?? 0;
    const pending = byStatus.get("pending") ?? 0;

    const failures = await db.query<{ row_no: number; reason: string | null }>(
      `select row_no, coalesce(reason, 'Unknown error') as reason
         from import_rows
        where org_id = $1 and import_id = $2 and status = 'failed'
        order by row_no
        limit $3`,
      [tenant.orgId, importId, MAX_IMPORT_FAILURES_SHOWN + 1],
    );

    const failedRows = failures.rows.slice(0, MAX_IMPORT_FAILURES_SHOWN).map((row) => ({
      rowNo: row.row_no,
      reason: row.reason ?? "Unknown error",
    }));

    return {
      importId,
      status: record.status,
      finished: record.status === "completed" || record.status === "refused",
      totalRows: record.row_count,
      done,
      failed,
      pending,
      refusalReason: record.refusal_reason,
      failedRows,
      failedRowsTruncated: failed > MAX_IMPORT_FAILURES_SHOWN,
    };
  });
}
