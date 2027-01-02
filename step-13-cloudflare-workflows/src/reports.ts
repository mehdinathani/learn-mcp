import {
  env,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import { z } from "zod";
import { forTenant, type PgClient } from "./db";
import {
  resolveTenant,
  resolveTenantStorage,
  tenantEnvelope,
  type Tenant,
  type TenantEnvelope,
  type TenantStorage,
} from "./tenant";

/**
 * Durable year-end sales reports through Cloudflare Workflows (step 13).
 *
 * One report is one Workflow instance. Its report ID is also the instance ID,
 * so the report row in Neon and the run in Cloudflare always point at each
 * other. A tool starts the run and returns immediately; the run reads the year
 * in pages, computes totals by month, product and customer, saves a draft, and
 * then waits for an admin's approval event.
 *
 * Two rules shape the background work:
 *
 * 1. Every step is safe to retry. Reads are deterministic keyset pages, the
 *    computed totals are pure functions of the saved page results, and the
 *    saves are upserts/updates keyed by (org_id, report_id). A retried step
 *    cannot create a second report or a duplicate row.
 *
 * 2. The tenant envelope travels in the Workflow parameters. Each step routes
 *    to the right database from that envelope, and the publish step re-checks
 *    the approver's current admin role and the starter's current membership in
 *    D1 immediately before changing the report to published.
 */

export const REPORT_WORKFLOW_NAME = "generate_sales_report";
export const REPORT_APPROVAL_EVENT = "report-approval";
export const REPORT_APPROVAL_TIMEOUT = "24 hours";
export const REPORT_PAGE_SIZE = 100;
// The status tool returns the monthly rows and only the top products and
// customers, so a large catalogue cannot flood the model's context.
export const REPORT_TOP_LIMIT = 10;
export const REPORT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REPORT_RETRIES = {
  retries: { limit: 3, delay: "2 seconds", backoff: "exponential" },
} as const satisfies WorkflowStepConfig;

export type ReportStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "failed";

export type ReportCursor = {
  orderedOn: string;
  orderId: string;
  lineNo: number;
};

export type ReportLine = {
  orderId: string;
  orderNumber: string;
  orderedOn: string;
  customer: string;
  city: string;
  product: string;
  category: string;
  lineNo: number;
  quantity: number;
  unitPrice: number;
};

export type ReportPage = {
  lines: ReportLine[];
  nextCursor: ReportCursor | null;
  done: boolean;
};

export type MonthlyTotal = {
  month: string;
  revenue: number;
  orders: number;
};

export type ProductTotal = {
  product: string;
  category: string;
  units: number;
  revenue: number;
};

export type CustomerTotal = {
  customer: string;
  city: string;
  orders: number;
  revenue: number;
};

export type ReportSummary = {
  year: number;
  orders: number;
  lines: number;
  totalRevenue: number;
  bestMonth: MonthlyTotal | null;
  topProduct: ProductTotal | null;
  topCustomer: CustomerTotal | null;
};

export type ReportWorkflowParams = {
  envelope: TenantEnvelope;
  reportId: string;
  year: number;
};

export type ReportApprovalPayload = {
  approverId: string;
  requestId: string;
};

export type StartedReport = {
  reportId: string;
  year: number;
  status: "queued";
};

export type ReportStatusView = {
  reportId: string;
  year: number;
  status: ReportStatus;
  currentStep: string;
  workflowStatus: string;
  finished: boolean;
  error: string | null;
  refusalReason: string | null;
  approvedBy: string | null;
  publishedAt: string | null;
  summary: ReportSummary | null;
  report: {
    monthly: MonthlyTotal[];
    topProducts: ProductTotal[];
    topCustomers: CustomerTotal[];
    productCount: number;
    customerCount: number;
  } | null;
};

/** A recoverable problem the model can explain to the user. */
export class ReportInputError extends Error {}

const workflowParamsSchema = z.object({
  envelope: z.object({
    orgId: z.string().min(1).max(100),
    userId: z.string().min(1).max(200),
    requestId: z.string().min(1).max(200),
  }),
  reportId: z.string().regex(REPORT_ID_PATTERN),
  year: z.number().int().min(2000).max(2100),
});

const approvalPayloadSchema = z.object({
  approverId: z.string().min(1).max(200),
  requestId: z.string().min(1).max(200),
});

function centsToAmount(cents: number): number {
  return Math.round(cents) / 100;
}

function lineRevenueCents(line: Pick<ReportLine, "quantity" | "unitPrice">): number {
  return Math.round(line.quantity * line.unitPrice * 100);
}

/** Pure totals for one year's order lines, sorted by month. */
export function computeMonthlyTotals(lines: ReportLine[]): MonthlyTotal[] {
  const months = new Map<string, { cents: number; orderIds: Set<string> }>();

  for (const line of lines) {
    const month = line.orderedOn.slice(0, 7);
    const entry = months.get(month) ?? { cents: 0, orderIds: new Set<string>() };
    entry.cents += lineRevenueCents(line);
    entry.orderIds.add(line.orderId);
    months.set(month, entry);
  }

  return [...months.entries()]
    .map(([month, entry]) => ({
      month,
      revenue: centsToAmount(entry.cents),
      orders: entry.orderIds.size,
    }))
    .sort((a, b) => a.month.localeCompare(b.month));
}

/** Pure totals for one year's order lines, highest revenue first. */
export function computeProductTotals(lines: ReportLine[]): ProductTotal[] {
  const products = new Map<string, { product: string; category: string; units: number; cents: number }>();

  for (const line of lines) {
    const key = `${line.product}\u0000${line.category}`;
    const entry = products.get(key) ?? {
      product: line.product,
      category: line.category,
      units: 0,
      cents: 0,
    };
    entry.units += line.quantity;
    entry.cents += lineRevenueCents(line);
    products.set(key, entry);
  }

  return [...products.values()]
    .map((entry) => ({
      product: entry.product,
      category: entry.category,
      units: entry.units,
      revenue: centsToAmount(entry.cents),
    }))
    .sort((a, b) => b.revenue - a.revenue || a.product.localeCompare(b.product));
}

/** Pure totals for one year's order lines, highest revenue first. */
export function computeCustomerTotals(lines: ReportLine[]): CustomerTotal[] {
  const customers = new Map<
    string,
    { customer: string; city: string; orderIds: Set<string>; cents: number }
  >();

  for (const line of lines) {
    const key = `${line.customer}\u0000${line.city}`;
    const entry = customers.get(key) ?? {
      customer: line.customer,
      city: line.city,
      orderIds: new Set<string>(),
      cents: 0,
    };
    entry.orderIds.add(line.orderId);
    entry.cents += lineRevenueCents(line);
    customers.set(key, entry);
  }

  return [...customers.values()]
    .map((entry) => ({
      customer: entry.customer,
      city: entry.city,
      orders: entry.orderIds.size,
      revenue: centsToAmount(entry.cents),
    }))
    .sort((a, b) => b.revenue - a.revenue || a.customer.localeCompare(b.customer));
}

export function buildReportSummary(
  year: number,
  lines: ReportLine[],
  monthly: MonthlyTotal[],
  products: ProductTotal[],
  customers: CustomerTotal[],
): ReportSummary {
  const uniqueOrders = new Set(lines.map((line) => line.orderId));
  const totalCents = lines.reduce((sum, line) => sum + lineRevenueCents(line), 0);
  const bestMonth =
    [...monthly].sort(
      (a, b) => b.revenue - a.revenue || a.month.localeCompare(b.month),
    )[0] ?? null;

  return {
    year,
    orders: uniqueOrders.size,
    lines: lines.length,
    totalRevenue: centsToAmount(totalCents),
    bestMonth,
    topProduct: products[0] ?? null,
    topCustomer: customers[0] ?? null,
  };
}

async function storageFor(params: ReportWorkflowParams): Promise<TenantStorage> {
  return await resolveTenantStorage(params.envelope.orgId);
}

async function markProgress(
  db: PgClient,
  params: ReportWorkflowParams,
  currentStep: string,
  allowedStatuses: ReportStatus[] = ["running"],
): Promise<void> {
  const updated = await db.query(
    `update reports
        set current_step = $4, updated_at = now()
      where org_id = $1 and report_id = $2 and user_id = $3
        and status = any($5::text[])`,
    [
      params.envelope.orgId,
      params.reportId,
      params.envelope.userId,
      currentStep,
      allowedStatuses,
    ],
  );
  if (updated.rowCount === 0) {
    throw new Error("The report row was not found while recording progress.");
  }
}

async function readOrdersPage(
  db: PgClient,
  orgId: string,
  year: number,
  cursor: ReportCursor | null,
  pageNumber: number,
): Promise<ReportPage> {
  const rows = await db.query<{
    order_id: string;
    order_number: string;
    ordered_on: string;
    customer: string;
    city: string;
    product: string;
    category: string;
    line_no: number;
    quantity: number;
    unit_price: number;
  }>(
    `select
       o.order_id::text as order_id,
       o.order_number,
       o.ordered_on::text as ordered_on,
       cu.name as customer,
       cu.city,
       p.name as product,
       c.name as category,
       i.line_no,
       i.quantity,
       i.unit_price::float8 as unit_price
     from orders as o
     join order_items as i
       on i.org_id = o.org_id and i.order_id = o.order_id
     join customers as cu
       on cu.org_id = o.org_id and cu.customer_id = o.customer_id
     join products as p
       on p.org_id = i.org_id and p.product_id = i.product_id
     join categories as c
       on c.org_id = p.org_id and c.category_id = p.category_id
     where o.org_id = $1
       and o.ordered_on >= make_date($2, 1, 1)
       and o.ordered_on < make_date($2 + 1, 1, 1)
       and (
         $3::date is null
         or (o.ordered_on, o.order_id, i.line_no) > ($3::date, $4::uuid, $5::integer)
       )
     order by o.ordered_on, o.order_id, i.line_no
     limit $6`,
    [
      orgId,
      year,
      cursor?.orderedOn ?? null,
      cursor?.orderId ?? null,
      cursor?.lineNo ?? null,
      REPORT_PAGE_SIZE + 1,
    ],
  );

  const hasMore = rows.rows.length > REPORT_PAGE_SIZE;
  const pageRows = hasMore ? rows.rows.slice(0, REPORT_PAGE_SIZE) : rows.rows;
  const lines: ReportLine[] = pageRows.map((row) => ({
    orderId: row.order_id,
    orderNumber: row.order_number,
    orderedOn: row.ordered_on,
    customer: row.customer,
    city: row.city,
    product: row.product,
    category: row.category,
    lineNo: Number(row.line_no),
    quantity: Number(row.quantity),
    unitPrice: Number(row.unit_price),
  }));

  const last = lines[lines.length - 1];
  return {
    lines,
    nextCursor:
      hasMore && last
        ? { orderedOn: last.orderedOn, orderId: last.orderId, lineNo: last.lineNo }
        : null,
    done: !hasMore,
  };
}

/**
 * The Workflow itself. `run` only orchestrates named steps; every database
 * read/write and every D1 membership check happens inside a step callback, so
 * Cloudflare can save the step's result and resume from it after a crash.
 */
export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportWorkflowParams> {
  async run(
    event: Readonly<WorkflowEvent<ReportWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<unknown> {
    const parsed = workflowParamsSchema.safeParse(event.payload);
    if (!parsed.success) {
      throw new Error("The report Workflow received invalid parameters.");
    }
    const params = parsed.data;

    await step.do("prepare report", REPORT_RETRIES, async () => {
      const storage = await storageFor(params);
      await forTenant(storage, async (db) => {
        const updated = await db.query(
          `update reports
              set status = 'running', current_step = 'reading orders', updated_at = now()
            where org_id = $1 and report_id = $2 and user_id = $3
              and status in ('queued', 'running')`,
          [params.envelope.orgId, params.reportId, params.envelope.userId],
        );
        if (updated.rowCount === 0) {
          throw new Error("The report row was not found when starting the job.");
        }
      });
      return { prepared: true };
    });

    const allLines: ReportLine[] = [];
    let cursor: ReportCursor | null = null;
    let pageNumber = 1;

    for (;;) {
      const cursorForStep = cursor;
      const pageNumberForStep = pageNumber;
      const page = await step.do(
        `read orders page ${pageNumberForStep}`,
        REPORT_RETRIES,
        async () => {
          const storage = await storageFor(params);
          return await forTenant(storage, async (db) => {
            const result = await readOrdersPage(
              db,
              params.envelope.orgId,
              params.year,
              cursorForStep,
              pageNumberForStep,
            );
            await markProgress(db, params, `read orders page ${pageNumberForStep}`);
            return result;
          });
        },
      );

      allLines.push(...page.lines);
      if (page.done) break;
      if (!page.nextCursor) {
        throw new Error("The report page cursor was missing before the end of the year.");
      }
      cursor = page.nextCursor;
      pageNumber += 1;
    }

    const monthly = await step.do("compute monthly totals", REPORT_RETRIES, async () => {
      const totals = computeMonthlyTotals(allLines);
      const storage = await storageFor(params);
      await forTenant(storage, async (db) => {
        await markProgress(db, params, "monthly totals computed");
      });
      return totals;
    });

    const products = await step.do("compute product totals", REPORT_RETRIES, async () => {
      const totals = computeProductTotals(allLines);
      const storage = await storageFor(params);
      await forTenant(storage, async (db) => {
        await markProgress(db, params, "product totals computed");
      });
      return totals;
    });

    const customers = await step.do("compute customer totals", REPORT_RETRIES, async () => {
      const totals = computeCustomerTotals(allLines);
      const storage = await storageFor(params);
      await forTenant(storage, async (db) => {
        await markProgress(db, params, "customer totals computed");
      });
      return totals;
    });

    const summary = buildReportSummary(params.year, allLines, monthly, products, customers);

    await step.do("save report", REPORT_RETRIES, async () => {
      const storage = await storageFor(params);
      await forTenant(storage, async (db) => {
        const updated = await db.query(
          `update reports
              set status = 'awaiting_approval',
                  current_step = 'waiting for approval',
                  order_count = $4,
                  line_count = $5,
                  total_revenue = $6,
                  summary = $7::jsonb,
                  monthly_totals = $8::jsonb,
                  product_totals = $9::jsonb,
                  customer_totals = $10::jsonb,
                  updated_at = now()
            where org_id = $1 and report_id = $2 and user_id = $3
              and status in ('running', 'awaiting_approval')`,
          [
            params.envelope.orgId,
            params.reportId,
            params.envelope.userId,
            summary.orders,
            summary.lines,
            summary.totalRevenue,
            JSON.stringify(summary),
            JSON.stringify(monthly),
            JSON.stringify(products),
            JSON.stringify(customers),
          ],
        );
        if (updated.rowCount === 0) {
          throw new Error("The report row was not found when saving the report.");
        }
      });
      return { saved: true, summary };
    });

    let approvalEvent: Awaited<ReturnType<WorkflowStep["waitForEvent"]>>;
    try {
      approvalEvent = await step.waitForEvent("wait for manager approval", {
        type: REPORT_APPROVAL_EVENT,
        timeout: REPORT_APPROVAL_TIMEOUT,
      });
    } catch (error) {
      const name = (error as Error).name;
      const message = (error as Error).message ?? "";
      const isTimeout =
        name === "WorkflowTimeoutError" ||
        name === "TimeoutError" ||
        /timed out|timeout/i.test(message);
      if (!isTimeout) throw error;
      await step.do("record approval timeout", REPORT_RETRIES, async () => {
        const storage = await storageFor(params);
        await forTenant(storage, async (db) => {
          await db.query(
            `update reports
                set status = 'refused',
                    current_step = 'refused',
                    refusal_reason = $3,
                    updated_at = now()
              where org_id = $1 and report_id = $2 and status = 'awaiting_approval'`,
            [
              params.envelope.orgId,
              params.reportId,
              `No admin approved the report within ${REPORT_APPROVAL_TIMEOUT}, so it was not published.`,
            ],
          );
        });
        return { refused: true };
      });
      return {
        status: "refused",
        reason: `No admin approved the report within ${REPORT_APPROVAL_TIMEOUT}.`,
      };
    }

    const approval = approvalPayloadSchema.safeParse(approvalEvent.payload);

    const published = await step.do("publish report", REPORT_RETRIES, async () => {
      const refusalReason = !approval.success
        ? "The approval event did not identify a valid approver."
        : await checkPublishAuthority(params, approval.data.approverId);
      const storage = await storageFor(params);

      return await forTenant(storage, async (db) => {
        const existing = await db.query<{
          status: ReportStatus;
          refusal_reason: string | null;
        }>(
          `select status, refusal_reason
             from reports
            where org_id = $1 and report_id = $2
            for update`,
          [params.envelope.orgId, params.reportId],
        );
        const row = existing.rows[0];
        if (!row) throw new Error("The report row was not found when publishing.");

        if (row.status === "published") {
          return { status: "published" as const, refusalReason: null };
        }
        if (row.status === "refused") {
          return {
            status: "refused" as const,
            refusalReason: row.refusal_reason ?? "The report was refused.",
          };
        }

        if (refusalReason) {
          await db.query(
            `update reports
                set status = 'refused',
                    current_step = 'refused',
                    refusal_reason = $3,
                    updated_at = now()
              where org_id = $1 and report_id = $2 and status = 'awaiting_approval'`,
            [params.envelope.orgId, params.reportId, refusalReason],
          );
          return { status: "refused" as const, refusalReason };
        }

        if (!approval.success) {
          throw new Error("The approval payload became invalid while publishing.");
        }

        const updated = await db.query(
          `update reports
              set status = 'published',
                  current_step = 'published',
                  approved_by = $3,
                  published_at = now(),
                  refusal_reason = null,
                  updated_at = now()
            where org_id = $1 and report_id = $2 and status = 'awaiting_approval'`,
          [params.envelope.orgId, params.reportId, approval.data.approverId],
        );
        if (updated.rowCount === 0) {
          // Another attempt or caller already reached a terminal state. Re-read
          // the row so a retry still returns a truthful result.
          const latest = await db.query<{
            status: ReportStatus;
            refusal_reason: string | null;
          }>(
            `select status, refusal_reason
               from reports
              where org_id = $1 and report_id = $2`,
            [params.envelope.orgId, params.reportId],
          );
          const latestRow = latest.rows[0];
          if (latestRow?.status === "published") {
            return { status: "published" as const, refusalReason: null };
          }
          return {
            status: "refused" as const,
            refusalReason:
              latestRow?.refusal_reason ?? "The report could not be published from its current state.",
          };
        }

        return { status: "published" as const, refusalReason: null };
      });
    });

    return published;
  }
}

async function checkPublishAuthority(
  params: ReportWorkflowParams,
  approverId: string,
): Promise<string | null> {
  const approver = await resolveTenant(approverId, params.envelope.orgId);
  if (!approver) {
    return "The approver is no longer a member of this company.";
  }
  if (approver.role !== "admin") {
    return "The approver is no longer an admin of this company.";
  }

  const starter = await resolveTenant(params.envelope.userId, params.envelope.orgId);
  if (!starter) {
    return "The user who started this report is no longer a member of this company.";
  }
  return null;
}

export async function startSalesReport(tenant: Tenant, year: number): Promise<StartedReport> {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new ReportInputError("year must be a whole year between 2000 and 2100.");
  }

  const reportId = crypto.randomUUID();
  const envelope = tenantEnvelope(tenant);

  await forTenant(tenant, async (db) => {
    await db.query(
      `insert into reports (org_id, report_id, user_id, report_year, status, current_step)
       values ($1, $2, $3, $4, 'queued', 'queued')`,
      [tenant.orgId, reportId, tenant.userId, year],
    );
  });

  try {
    await env.REPORT_WORKFLOW.create({
      id: reportId,
      params: { envelope, reportId, year } satisfies ReportWorkflowParams,
    });
  } catch (error) {
    console.error("report workflow start failed:", (error as Error).name);
    await forTenant(tenant, async (db) => {
      await db.query(
        `update reports
            set status = 'failed', current_step = 'could not start', updated_at = now()
          where org_id = $1 and report_id = $2`,
        [tenant.orgId, reportId],
      );
    }).catch((updateError: unknown) => {
      console.error(
        "could not record failed report start:",
        (updateError as Error).name,
      );
    });
    throw new ReportInputError(
      "The report job could not be started, so no report was queued. Tell the user to try again shortly.",
    );
  }

  return { reportId, year, status: "queued" };
}

type ReportRow = {
  report_id: string;
  report_year: number;
  status: ReportStatus;
  current_step: string;
  refusal_reason: string | null;
  approved_by: string | null;
  published_at: string | null;
  order_count: number;
  line_count: number;
  total_revenue: number;
  summary: ReportSummary | null;
  monthly_totals: MonthlyTotal[] | null;
  product_totals: ProductTotal[] | null;
  customer_totals: CustomerTotal[] | null;
};

export async function getReportStatus(
  tenant: Tenant,
  reportId: string,
): Promise<ReportStatusView | null> {
  const report = await forTenant(tenant, async (db) => {
    const result = await db.query<ReportRow>(
      `select
         report_id::text as report_id,
         report_year,
         status,
         current_step,
         refusal_reason,
         approved_by,
         published_at::text as published_at,
         order_count,
         line_count,
         total_revenue::float8 as total_revenue,
         summary,
         monthly_totals,
         product_totals,
         customer_totals
       from reports
       where org_id = $1 and report_id = $2 and user_id = $3`,
      [tenant.orgId, reportId, tenant.userId],
    );
    return result.rows[0] ?? null;
  });

  if (!report) return null;

  let workflowStatus = "unknown";
  let workflowError: string | null = null;
  try {
    const instance = await env.REPORT_WORKFLOW.get(reportId);
    const status = await instance.status();
    workflowStatus = status.status;
    if (status.error?.message) {
      workflowError = status.error.message;
    }
  } catch (error) {
    // The row may exist while a local test or a just-started instance cannot
    // be read back; the database status still tells a useful story.
    console.error("could not read report workflow status:", (error as Error).name);
  }

  let status: ReportStatus = report.status;
  let error = workflowError;
  if (
    (status === "queued" || status === "running") &&
    (workflowStatus === "errored" || workflowStatus === "terminated")
  ) {
    status = "failed";
    if (!error) {
      error =
        workflowStatus === "terminated"
          ? "The report job was stopped before it finished."
          : "The report job ended with an error before it finished.";
    }
  }
  if (status === "failed" && !error) {
    error = "The report job failed before it could finish.";
  }

  const ready = status === "awaiting_approval" || status === "published";
  const summary = ready ? (report.summary ?? null) : null;
  const details =
    ready &&
    report.monthly_totals &&
    report.product_totals &&
    report.customer_totals
      ? {
          monthly: report.monthly_totals,
          topProducts: report.product_totals.slice(0, REPORT_TOP_LIMIT),
          topCustomers: report.customer_totals.slice(0, REPORT_TOP_LIMIT),
          productCount: report.product_totals.length,
          customerCount: report.customer_totals.length,
        }
      : null;

  return {
    reportId: report.report_id,
    year: report.report_year,
    status,
    currentStep: report.current_step,
    workflowStatus,
    finished: status === "published" || status === "refused" || status === "failed",
    error,
    refusalReason: report.refusal_reason,
    approvedBy: report.approved_by,
    publishedAt: report.published_at,
    summary,
    report: details,
  };
}

export type ApprovalRequestResult =
  | { ok: true; reportId: string }
  | { ok: false; reason: string };

/**
 * Sends the approval event to a report that is waiting for one. The caller is
 * already known to be an admin of the company (checked again here); the
 * Workflow checks the role and membership again right before publishing, so a
 * demotion between this call and the publish step still refuses the report.
 */
export async function requestReportApproval(
  tenant: Tenant,
  reportId: string,
): Promise<ApprovalRequestResult> {
  if (tenant.role !== "admin") {
    throw new ReportInputError(
      "Only an admin of this company can approve a report (403 Forbidden).",
    );
  }

  const report = await forTenant(tenant, async (db) => {
    const result = await db.query<{ status: ReportStatus; refusal_reason: string | null }>(
      `select status, refusal_reason
         from reports
        where org_id = $1 and report_id = $2`,
      [tenant.orgId, reportId],
    );
    return result.rows[0] ?? null;
  });

  if (!report) {
    return { ok: false, reason: "No report with that ID was found in this company." };
  }
  if (report.status === "published") {
    return { ok: false, reason: "That report is already published." };
  }
  if (report.status === "refused") {
    return {
      ok: false,
      reason: `That report was refused and cannot be approved: ${report.refusal_reason ?? "no reason was recorded."}`,
    };
  }
  if (report.status === "failed") {
    return { ok: false, reason: "That report failed and cannot be approved." };
  }
  if (report.status !== "awaiting_approval") {
    return {
      ok: false,
      reason:
        `That report is not waiting for approval yet (current status: ${report.status}). ` +
        "Check get_report_status and wait until it is awaiting_approval.",
    };
  }

  const payload: ReportApprovalPayload = {
    approverId: tenant.userId,
    requestId: crypto.randomUUID(),
  };

  try {
    const instance = await env.REPORT_WORKFLOW.get(reportId);
    await instance.sendEvent({ type: REPORT_APPROVAL_EVENT, payload });
  } catch (error) {
    console.error("report approval event failed:", (error as Error).name);
    return {
      ok: false,
      reason:
        "The approval could not be sent to the running report. Check get_report_status; " +
        "if it is still awaiting_approval, try again shortly.",
    };
  }

  return { ok: true, reportId };
}
