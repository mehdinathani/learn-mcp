import { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { auth, mcpResource } from "./auth";
import {
  acceptInvitationPage,
  companySsoPage,
  consentPage,
  selectCompanyPage,
  signInPage,
} from "./pages";
import { listCompanyMembers, listUserCompanies } from "./orgs";
import { resolveTenant, type Tenant } from "./tenant";
import { forTenant } from "./db";
import { getSettings, updateSettings } from "./settings";
import { updatePlaybook } from "./playbook";
import { attachSkills } from "./skills";
import { inviteMember, MemberToolError, removeMember } from "./members";
import { describeSchema } from "./schema";
import { EmbeddingError, embed, embedQuery, type EmbeddingResult } from "./embeddings";
import { splitNumberedRules, type PolicyPassage } from "./embedding-core";
import { replacePolicyDocument } from "./policies";
import {
  MAX_PRODUCT_LIMIT,
  findProductsByDescription,
  searchPolicyPassages,
} from "./retrieval";
import {
  OrderInputError,
  createOrder,
  getOrderFormOptions,
  getSalesSummary,
  isIsoDate,
  listOrders,
  type SalesSummaryGroup,
} from "./orders";
import { WIDGET_URIS, registerWidgetResources } from "./widgets";
import {
  BUSINESS_QUESTIONS,
  COMPARISONS,
  COMPARISON_IDS,
  QUESTION_IDS,
  renderRows,
  runComparison,
  runQuestion,
  type ComparisonId,
  type QuestionId,
} from "./sales";
import { userStateFor, type DraftOrder } from "./user-state";
import {
  IMPORT_DLQ_NAME,
  IMPORT_HEADER,
  IMPORT_ID_PATTERN,
  ImportInputError,
  MAX_IMPORT_CSV_CHARS,
  MAX_IMPORT_ROWS,
  consumeImportDeadLetterBatch,
  consumeImportQueueBatch,
  getImportStatus,
  startOrderImport,
} from "./imports";
import {
  REPORT_ID_PATTERN,
  ReportInputError,
  getReportStatus,
  requestReportApproval,
  startSalesReport,
} from "./reports";

// Durable Object and Workflow classes must be exported from the Worker's entry
// module so the `UserState` and `GenerateSalesReport` exports in
// cloudflare.config.ts find them.
export { UserState } from "./user-state";
export { GenerateSalesReport } from "./reports";

/**
 * Stockroom's sales data, read over MCP (step 5).
 *
 * The notes are gone. What replaced them is the business database the rest of
 * the bootcamp builds on: Neon Postgres, reached with `pg`, holding one company's
 * customers, products, orders and order lines in third normal form.
 *
 * The boundary that matters here is the one around SQL. Tools are a menu of
 * questions this file wrote and reviewed; they take a name and two numbers, never
 * a query. The company is not an argument either: it comes from the verified
 * token, and `resolveTenant` re-checks membership in D1 on every request, so a
 * demoted or removed person loses access on their next call.
 */

const SERVER_NAME = "learn-mcp-step-13";

const MAX_LIMIT = 25;
const MAX_MONTHS = 36;
const MAX_ORDER_PAGE = 50;
const MAX_ORDER_LINES = 50;
const MAX_QUANTITY = 100_000;
// Larger than the policy splitter's 20,000-character limit so an oversized
// document reaches the splitter and gets its specific, actionable error.
const MAX_POLICY_TEXT_INPUT = 100_000;

/** A YYYY-MM-DD date that is also a real calendar date. */
const isoDateSchema = (label: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, `${label} must use YYYY-MM-DD.`)
    .refine(isIsoDate, `${label} is not a real calendar date.`);

/** A tool error the model can act on, rather than a crash it cannot read. */
function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

/**
 * Checks the signed-in user's write limit before a write tool does anything.
 * Returns null when the call may go ahead, or the recoverable error to return.
 */
async function checkWriteLimit(tenant: Tenant) {
  try {
    const result = await userStateFor(tenant).checkRateLimit();
    if (result.allowed) return null;
    return toolError(
      `Write rate limit reached: at most ${result.limit} write-tool calls per user per minute. ` +
        `Try again in ${result.retryAfterSeconds} second${result.retryAfterSeconds === 1 ? "" : "s"}. ` +
        "Read-only tools still work.",
    );
  } catch (error) {
    console.error("user state unavailable:", (error as Error).name);
    return toolError(
      "The server could not check the write rate limit, so nothing was changed. Tell the user to try again shortly.",
    );
  }
}

const draftLineOutputSchema = z.object({
  product: z.string(),
  quantity: z.number().int(),
});

const draftOutputSchema = z.object({
  customer: z.string().nullable(),
  orderNumber: z.string().nullable(),
  orderedOn: z.string().nullable(),
  lines: z.array(draftLineOutputSchema),
  updatedAt: z.string().describe("When the draft last changed, as an ISO timestamp."),
});

/** Turns the stored draft into the public shape sent to the model and client. */
function presentDraft(draft: DraftOrder) {
  return {
    customer: draft.customer,
    orderNumber: draft.orderNumber,
    orderedOn: draft.orderedOn,
    lines: draft.lines,
    updatedAt: new Date(draft.updatedAt).toISOString(),
  };
}

function draftText(draft: DraftOrder): string {
  const details = [
    draft.orderedOn ? `order date ${draft.orderedOn}` : null,
    draft.orderNumber ? `order number ${draft.orderNumber}` : null,
  ].filter((part): part is string => part !== null);
  const heading =
    `Draft order for ${draft.customer ?? "(no customer yet)"}` +
    (details.length > 0 ? ` (${details.join(", ")})` : "");
  const lines =
    draft.lines.length === 0
      ? "No product lines yet."
      : draft.lines.map((line) => `- ${line.product} × ${line.quantity}`).join("\n");

  return (
    `${heading}:\n${lines}\n\n` +
    `Last changed ${new Date(draft.updatedAt).toISOString()}. ` +
    "Submit it with submit_draft, or discard it with clear_draft. " +
    "A draft left untouched for 24 hours is cleared automatically."
  );
}

/**
 * Turns a database failure into an answer the model can explain, and logs it so
 * the person operating the server sees the real cause.
 */
function databaseError(error: unknown) {
  // Log the code, not the message: a constraint error can quote the failing
  // row's values, and logs must not become a second copy of the data (19.10).
  const code = (error as { code?: unknown }).code;
  console.error("query failed:", typeof code === "string" ? code : (error as Error).name);
  return toolError(
    "The sales database did not answer. This is a problem on the server, not in the question: " +
      "tell the user the data is temporarily unavailable and suggest trying again shortly.",
  );
}

const rowSchema = z.record(z.string(), z.unknown());

/**
 * Builds one request's server around the resolved tenant context. Every tool,
 * resource and prompt registered here closes over that context; none may take a
 * company or user ID as input, and none reads the token itself.
 */
function createServer(tenant: Tenant) {
  const server = new McpServer({
    name: SERVER_NAME,
    version: "1.0.0",
  });

  // --- MCP Apps widget resources (step 9) ----------------------------------
  registerWidgetResources(server);

  // --- The design ----------------------------------------------------------
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "List the tables in Stockroom's sales database with their columns, keys and constraints. " +
        "Use this when the user asks how the data is organised, what tables or columns exist, what the " +
        "primary or foreign keys are, or why the design is normalised. It returns structure only, never rows.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            schema: z.string().describe("`public` holds the business tables; `staging` holds the original flat sheet."),
            table: z.string(),
            columns: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                nullable: z.boolean(),
                default: z.string().nullable(),
              }),
            ),
            constraints: z.array(
              z.object({
                kind: z.enum(["primary key", "unique", "foreign key", "check"]),
                definition: z.string().describe("The constraint as Postgres reports it, for example PRIMARY KEY (org_id, order_id)."),
              }),
            ),
          }),
        ),
        count: z.number().int().describe("How many tables are described."),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const tables = await forTenant(tenant, (db) => describeSchema(db));

        const text = tables
          .map((table) => {
            const columns = table.columns
              .map((column) => `${column.name} ${column.type}${column.nullable ? "" : " not null"}`)
              .join(", ");
            // Every constraint, not just the primary key: the foreign keys are
            // what let the model explain how the tables relate, and a summary
            // that hides them forces it to guess from column names.
            const constraints =
              table.constraints.length === 0
                ? "  no constraints"
                : table.constraints.map((entry) => `  - ${entry.definition}`).join("\n");

            return [`${table.schema}.${table.table}`, `  columns: ${columns}`, constraints].join("\n");
          })
          .join("\n\n");

        return {
          content: [
            {
              type: "text",
              text:
                `${tables.length} tables:\n\n${text}\n\n` +
                "`public` is the normalised design (third normal form). `staging` is the flat sheet the data arrived in. " +
                "Every key and foreign key starts with `org_id`, so a join must match on the company as well as the id.",
            },
          ],
          structuredContent: { tables, count: tables.length },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  // --- The questions -------------------------------------------------------
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one named question about this company's sales, using a fixed query. Use this for anything about " +
        "revenue, products, customers, categories, cities or orders: pick the question whose description matches " +
        "what the user asked. Do not invent a question name, and do not claim a number that is not in the result. " +
        "If no question fits, say which ones exist and ask which is closest.",
      inputSchema: z.object({
        question: z
          .enum(QUESTION_IDS as [QuestionId, ...QuestionId[]])
          .describe(
            QUESTION_IDS.map((id) => `${id}: ${BUSINESS_QUESTIONS[id].title} — use when ${BUSINESS_QUESTIONS[id].when}`).join(
              "\n",
            ),
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIMIT)
          .default(5)
          .describe(`How many rows to return for the ranked questions, 1 to ${MAX_LIMIT}. Ignored by questions that return one row.`),
        months: z
          .number()
          .int()
          .min(1)
          .max(MAX_MONTHS)
          .default(12)
          .describe(`How many months back monthly_revenue looks, 1 to ${MAX_MONTHS}. Ignored by the other questions.`),
      }),
      outputSchema: z.object({
        question: z.string(),
        title: z.string(),
        columns: z.array(z.string()),
        rows: z.array(rowSchema),
        rowCount: z.number().int(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ question, limit, months }) => {
      try {
        const result = await forTenant(tenant, (db) =>
          runQuestion(db, question, tenant.orgId, { limit, months }),
        );

        return {
          content: [
            {
              type: "text",
              text:
                `${BUSINESS_QUESTIONS[question].title} for this company ` +
                `(${result.rows.length} row${result.rows.length === 1 ? "" : "s"}):\n\n` +
                renderRows(result.columns, result.rows),
            },
          ],
          structuredContent: {
            question,
            title: BUSINESS_QUESTIONS[question].title,
            columns: result.columns,
            rows: result.rows,
            rowCount: result.rows.length,
          },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  // --- Why the design matters ---------------------------------------------
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat sheet with the normalised design",
      description:
        "Run the same question against the original flat spreadsheet and against the normalised tables, and show " +
        "the differences plus the anomalies the flat design causes. Use this when the user asks why the data is " +
        "normalised, what was wrong with the old sheet, or what first, second or third normal form fixed.",
      inputSchema: z.object({
        question: z
          .enum(COMPARISON_IDS as [ComparisonId, ...ComparisonId[]])
          .describe(
            COMPARISON_IDS.map((id) => `${id}: ${COMPARISONS[id].title}`).join("\n"),
          ),
      }),
      outputSchema: z.object({
        question: z.string(),
        title: z.string(),
        flat: z.array(rowSchema).describe("Rows from the original flat sheet."),
        normalized: z.array(rowSchema).describe("Rows from the normalised tables."),
        differences: z.array(
          z.object({
            key: z.string(),
            flat: z.unknown(),
            normalized: z.unknown(),
            delta: z.number().nullable().describe("Normalised minus flat, rounded to two decimals."),
          }),
        ),
        anomalies: z.array(z.string()).describe("Problems found in the flat data, read from the rows."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      try {
        const result = await forTenant(tenant, (db) =>
          runComparison(db, question, tenant.orgId),
        );

        const differing = result.differences.filter((entry) => entry.delta !== null && entry.delta !== 0);

        const lines = [
          `${result.title}:`,
          "",
          "Flat sheet:",
          renderRows(Object.keys(result.flat[0] ?? {}), result.flat),
          "",
          "Normalised design:",
          renderRows(Object.keys(result.normalized[0] ?? {}), result.normalized),
          "",
          differing.length === 0
            ? "The two designs agree on this question."
            : `They differ on ${differing.length} of ${result.differences.length} keys:\n${differing
                .map((entry) => `- ${entry.key}: flat ${String(entry.flat)}, normalised ${String(entry.normalized)} (${entry.delta! > 0 ? "+" : ""}${entry.delta})`)
                .join("\n")}`,
          "",
          result.anomalies.length === 0
            ? "No anomalies found in the flat data."
            : `Anomalies in the flat data:\n${result.anomalies.map((anomaly) => `- ${anomaly}`).join("\n")}`,
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            question,
            title: result.title,
            flat: result.flat,
            normalized: result.normalized,
            differences: result.differences,
            anomalies: result.anomalies,
          },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  // --- Production data tools (step 6) --------------------------------------

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Show this company's orders as an interactive orders table, newest first, one page at a time. " +
        "Use when the user asks to show, list, view or search orders, recent orders, a customer's orders " +
        "or orders containing a product. Filter by an order date range (from and to, YYYY-MM-DD), a " +
        "customer name (part of the name is enough) or a product name. The reply includes a summary of the " +
        "whole filtered set and, when more orders exist, a cursor for the next page. For totals by month, " +
        "product or customer (a sales chart) use get_sales_summary; to fill in a new order use " +
        "open_order_form. The text reply carries the same rows for clients that cannot show widgets.",
      inputSchema: z.object({
        from: isoDateSchema("from").optional().describe("Earliest order date to include, YYYY-MM-DD."),
        to: isoDateSchema("to").optional().describe("Latest order date to include, YYYY-MM-DD."),
        customer: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Part of a customer's name to match, case-insensitive."),
        product: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Part of a product's name; returns orders that contain a matching product."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_ORDER_PAGE)
          .default(10)
          .describe(`Orders per page, 1 to ${MAX_ORDER_PAGE}.`),
        cursor: z
          .string()
          .max(500)
          .optional()
          .describe("The nextCursor from a previous list_orders reply. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            orderNumber: z.string(),
            orderedOn: z.string(),
            customer: z.string(),
            city: z.string(),
            lines: z.number().int(),
            total: z.number(),
          }),
        ),
        summary: z.object({
          orders: z.number().int().describe("Number of orders matching the filters, across all pages."),
          revenue: z.number().describe("Total revenue of those orders."),
        }),
        page: z.object({
          limit: z.number().int(),
          returned: z.number().int(),
          hasMore: z.boolean(),
          nextCursor: z.string().nullable().describe("Pass this back as cursor for the next page."),
        }),
      }),
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: WIDGET_URIS.ordersTable } },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      try {
        const result = await forTenant(tenant, (db) =>
          listOrders(
            db,
            tenant.orgId,
            {
              ...(from ? { from } : {}),
              ...(to ? { to } : {}),
              ...(customer ? { customer } : {}),
              ...(product ? { product } : {}),
            },
            limit,
            cursor ?? null,
          ),
        );

        const columns = ["order", "date", "customer", "city", "lines", "total"];
        const rows = result.orders.map((order) => ({
          order: order.orderNumber,
          date: order.orderedOn,
          customer: order.customer,
          city: order.city,
          lines: order.lines,
          total: order.total,
        }));

        const summaryLine =
          `${result.summary.orders} order${result.summary.orders === 1 ? "" : "s"} match` +
          (result.summary.orders === 0 ? "." : `, worth ${result.summary.revenue}.`) +
          ` Showing ${result.page.returned} on this page.`;

        const more = result.page.nextCursor
          ? `\n\nMore orders exist. Call list_orders again with cursor \`${result.page.nextCursor}\` for the next page.`
          : "";

        return {
          content: [{ type: "text", text: `${summaryLine}\n\n${renderRows(columns, rows)}${more}` }],
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof OrderInputError) return toolError(error.message);
        return databaseError(error);
      }
    },
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Sales summary chart",
      description:
        "Show this company's sales as an interactive bar chart, summarised by month, product or customer. " +
        "Use when the user asks how sales or revenue have gone over time, which products or customers " +
        "bring in the most money, or for a visual overview of revenue. On every call, groupBy is month, " +
        "product or customer; limit is 1 to 25 rows, and months is 1 to 36 for monthly grouping. " +
        "For raw order rows use list_orders; to enter a new order use open_order_form. " +
        "The text reply carries the same table for clients that cannot show widgets.",
      inputSchema: z.object({
        groupBy: z
          .enum(["month", "product", "customer"])
          .describe(
            "What to group by: `month` gives revenue per month, `product` gives units and revenue per product, `customer` gives orders and revenue per customer.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIMIT)
          .default(10)
          .describe(`How many rows to return, 1 to ${MAX_LIMIT}.`),
        months: z
          .number()
          .int()
          .min(1)
          .max(MAX_MONTHS)
          .default(12)
          .describe(`How many recent months to include when groupBy is month, 1 to ${MAX_MONTHS}. Ignored otherwise.`),
      }),
      outputSchema: z.object({
        groupBy: z.enum(["month", "product", "customer"]),
        title: z.string(),
        columns: z.array(z.string()),
        rows: z.array(rowSchema),
        rowCount: z.number().int(),
      }),
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: WIDGET_URIS.salesChart } },
    },
    async ({ groupBy, limit, months }) => {
      try {
        const result = await forTenant(tenant, (db) =>
          getSalesSummary(db, tenant.orgId, groupBy as SalesSummaryGroup, { limit, months }),
        );

        return {
          content: [
            {
              type: "text",
              text:
                `${result.title} (${result.rowCount} row${result.rowCount === 1 ? "" : "s"}):\n\n` +
                renderRows(result.columns, result.rows),
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create a new order for a customer of this company, with one or more product lines, in one " +
        "transaction. Identify the customer and products by their exact names as they appear in the company's " +
        "data. The price is copied from each product's current list price, never supplied by the caller. " +
        "Before calling it, confirm the customer, exact products, quantities and order date with the user; " +
        "the call writes data. Use this when the user clearly asks to place or record an order and has given " +
        "the customer and products; when the user wants to fill in an order form themselves, use " +
        "open_order_form instead. The order form widget calls this same tool when the user submits it.",
      inputSchema: z.object({
        customer: z
          .string()
          .min(1)
          .max(200)
          .describe("The exact customer name in this company's records."),
        orderNumber: z
          .string()
          .regex(
            /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/,
            "orderNumber must be 1 to 40 characters: letters, digits, hyphens or underscores, starting with a letter or digit.",
          )
          .optional()
          .describe("Optional order number. Leave out to generate a unique one."),
        orderedOn: isoDateSchema("orderedOn")
          .optional()
          .describe("Optional order date, YYYY-MM-DD. Defaults to today."),
        lines: z
          .array(
            z.object({
              product: z
                .string()
                .min(1)
                .max(200)
                .describe("The exact product name in this company's catalogue."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(MAX_QUANTITY)
                .describe(`Units to order, 1 to ${MAX_QUANTITY}.`),
            }),
          )
          .min(1)
          .max(MAX_ORDER_LINES)
          .describe(`One to ${MAX_ORDER_LINES} product lines. Each product may appear at most once.`),
      }),
      outputSchema: z.object({
        orderNumber: z.string(),
        orderedOn: z.string(),
        customer: z.string(),
        city: z.string(),
        lines: z.array(
          z.object({
            lineNo: z.number().int(),
            product: z.string(),
            quantity: z.number().int(),
            unitPrice: z.number(),
            lineTotal: z.number(),
          }),
        ),
        total: z.number(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer, orderNumber, orderedOn, lines }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      try {
        const created = await forTenant(tenant, (db) =>
          createOrder(db, tenant.orgId, {
            customer,
            ...(orderNumber ? { orderNumber } : {}),
            ...(orderedOn ? { orderedOn } : {}),
            lines,
          }),
        );

        const lineText = created.lines
          .map(
            (line) =>
              `- ${line.lineNo}. ${line.product} × ${line.quantity} at ${line.unitPrice} = ${line.lineTotal}`,
          )
          .join("\n");

        return {
          content: [
            {
              type: "text",
              text:
                `Created order ${created.orderNumber} for ${created.customer} (${created.city}) on ${created.orderedOn}:\n\n` +
                `${lineText}\n\nTotal: ${created.total}`,
            },
          ],
          structuredContent: created,
        };
      } catch (error) {
        if (error instanceof OrderInputError) return toolError(error.message);
        if ((error as { code?: string }).code === "23505") {
          return toolError(
            "An order with that order number already exists in this company. Leave orderNumber out to " +
              "generate a new one, or choose a different number.",
          );
        }
        return databaseError(error);
      }
    },
  );

  // --- Draft orders in the user's Durable Object (step 11) ------------------

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to draft order",
      description:
        "Add a product and quantity to the signed-in user's open draft order. The draft is kept in " +
        "this user's own Durable Object, so it survives between messages and calls, and only this " +
        "user sees it. If the product is already in the draft, the quantities are added together. " +
        "Give the customer's exact name when starting the draft, or later before submitting; leave " +
        "customer out to keep the one already set. Review the draft with view_draft and save it as " +
        "a real order with submit_draft. This writes state and counts toward the write rate limit.",
      inputSchema: z.object({
        customer: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe(
            "Exact customer name in this company's records. Sets or replaces the draft's customer; leave out to keep the current customer.",
          ),
        orderNumber: z
          .string()
          .regex(
            /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/,
            "orderNumber must be 1 to 40 characters: letters, digits, hyphens or underscores, starting with a letter or digit.",
          )
          .optional()
          .describe("Optional order number for the eventual order. Leave out to generate one on submit."),
        orderedOn: isoDateSchema("orderedOn")
          .optional()
          .describe("Optional order date, YYYY-MM-DD. Defaults to today on submit."),
        product: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe("Exact product name in this company's catalogue."),
        quantity: z
          .number()
          .int()
          .min(1)
          .max(MAX_QUANTITY)
          .describe(
            `Units to add, 1 to ${MAX_QUANTITY}. If the product is already in the draft, this quantity is added to its line.`,
          ),
      }),
      outputSchema: z.object({
        draft: draftOutputSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer, orderNumber, orderedOn, product, quantity }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      try {
        const result = await userStateFor(tenant).addToDraft({
          ...(customer !== undefined ? { customer } : {}),
          ...(orderNumber !== undefined ? { orderNumber } : {}),
          ...(orderedOn !== undefined ? { orderedOn } : {}),
          product,
          quantity,
        });
        if (!result.ok) return toolError(result.error);

        return {
          content: [{ type: "text", text: draftText(result.draft) }],
          structuredContent: { draft: presentDraft(result.draft) },
        };
      } catch (error) {
        console.error("draft add failed:", (error as Error).name);
        return toolError(
          "The draft could not be updated because the user-state service did not answer. Nothing was changed; try again shortly.",
        );
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View draft order",
      description:
        "Read the signed-in user's current draft order: its customer, optional order number and date, " +
        "and product lines with quantities. Returns draft: null when there is no draft yet. This is " +
        "read-only and does not count toward the write rate limit.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        draft: draftOutputSchema.nullable(),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const draft = await userStateFor(tenant).getDraft();
        if (!draft) {
          return {
            content: [{ type: "text", text: "There is no draft order for this user yet. Use add_to_draft to start one." }],
            structuredContent: { draft: null },
          };
        }

        return {
          content: [{ type: "text", text: draftText(draft) }],
          structuredContent: { draft: presentDraft(draft) },
        };
      } catch (error) {
        console.error("draft read failed:", (error as Error).name);
        return toolError(
          "The draft could not be read because the user-state service did not answer. Tell the user to try again shortly.",
        );
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear draft order",
      description:
        "Discard the signed-in user's unfinished draft order. Saved orders in the database are not " +
        "affected. Use this when the user wants to start over or abandon a draft.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        cleared: z.boolean().describe("True when a draft existed and was cleared; false when there was none."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      try {
        const { cleared } = await userStateFor(tenant).clearDraft();
        return {
          content: [
            {
              type: "text",
              text: cleared ? "Cleared the draft order." : "There was no draft order to clear.",
            },
          ],
          structuredContent: { cleared },
        };
      } catch (error) {
        console.error("draft clear failed:", (error as Error).name);
        return toolError(
          "The draft could not be cleared because the user-state service did not answer. Nothing was changed; try again shortly.",
        );
      }
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit draft order",
      description:
        "Validate the signed-in user's draft order and save it as a real order in the company's " +
        "database, using the same ordering logic and current catalogue prices as create_order. " +
        "The draft must have a customer and at least one product line. The draft is cleared only " +
        "after the order is saved; if validation or saving fails, the draft is kept so it can be " +
        "corrected and submitted again. This writes data and counts toward the write rate limit.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orderNumber: z.string(),
        orderedOn: z.string(),
        customer: z.string(),
        city: z.string(),
        lines: z.array(
          z.object({
            lineNo: z.number().int(),
            product: z.string(),
            quantity: z.number().int(),
            unitPrice: z.number(),
            lineTotal: z.number(),
          }),
        ),
        total: z.number(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      const stub = userStateFor(tenant);
      let draft: DraftOrder | null;
      try {
        draft = await stub.getDraft();
      } catch (error) {
        console.error("draft read failed:", (error as Error).name);
        return toolError(
          "The draft could not be read because the user-state service did not answer. Nothing was submitted; try again shortly.",
        );
      }

      if (!draft) {
        return toolError("There is no draft order to submit. Use add_to_draft to start one.");
      }
      if (draft.customer === null || draft.customer.trim() === "") {
        return toolError(
          "The draft has no customer yet. Call add_to_draft with the customer's exact name before submitting.",
        );
      }
      if (draft.lines.length === 0) {
        return toolError(
          "The draft has no product lines yet. Call add_to_draft with a product and quantity before submitting.",
        );
      }

      const customer = draft.customer;
      let created;
      try {
        created = await forTenant(tenant, (db) =>
          createOrder(db, tenant.orgId, {
            customer,
            ...(draft.orderNumber ? { orderNumber: draft.orderNumber } : {}),
            ...(draft.orderedOn ? { orderedOn: draft.orderedOn } : {}),
            lines: draft.lines,
          }),
        );
      } catch (error) {
        if (error instanceof OrderInputError) return toolError(error.message);
        if ((error as { code?: string }).code === "23505") {
          return toolError(
            "An order with that order number already exists in this company. The draft was kept. " +
              "Change the order number by clearing the draft and adding its lines again without it, or submit it later with a different number.",
          );
        }
        return databaseError(error);
      }

      let cleared = false;
      let cleanupFailed = false;
      try {
        cleared = (await stub.clearDraft({ expectedVersion: draft.version })).cleared;
      } catch (error) {
        cleanupFailed = true;
        console.error("draft cleanup failed:", (error as Error).name);
      }

      const lineText = created.lines
        .map(
          (line) =>
            `- ${line.lineNo}. ${line.product} × ${line.quantity} at ${line.unitPrice} = ${line.lineTotal}`,
        )
        .join("\n");
      const afterSubmit = cleanupFailed
        ? "\n\nThe order was saved, but the draft could not be cleared; the old draft may still appear until it is cleared or expires."
        : cleared
          ? "\n\nThe draft has been cleared."
          : "\n\nThe draft changed while the order was being saved, so the newer draft was kept for review.";

      return {
        content: [
          {
            type: "text",
            text:
              `Submitted the draft as order ${created.orderNumber} for ${created.customer} (${created.city}) on ${created.orderedOn}:\n\n` +
              `${lineText}\n\nTotal: ${created.total}${afterSubmit}`,
          },
        ],
        structuredContent: created,
      };
    },
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open order form",
      description:
        "Open an interactive order-entry form for this company, ready with this company's customers and " +
        "products as choices. Use when the user wants to fill in or enter a new order by hand, or asks to " +
        "open, show or start an order form. Submitting the form calls create_order for the signed-in " +
        "company. This tool only opens the form and reads choices; it never creates or changes an order " +
        "by itself. The text reply lists the choices for clients that cannot show widgets.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        customers: z.array(
          z.object({
            name: z.string(),
            city: z.string(),
          }),
        ),
        products: z.array(
          z.object({
            name: z.string(),
            unitPrice: z.number(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: WIDGET_URIS.orderForm } },
    },
    async () => {
      try {
        const options = await forTenant(tenant, (db) => getOrderFormOptions(db, tenant.orgId));

        const customersText =
          options.customers.length === 0
            ? "no customers yet"
            : options.customers.map((entry) => `${entry.name} (${entry.city})`).join(", ");
        const productsText =
          options.products.length === 0
            ? "no products yet"
            : options.products.map((entry) => `${entry.name} (${entry.unitPrice})`).join(", ");

        return {
          content: [
            {
              type: "text",
              text:
                `Order form ready for this company. Customers: ${customersText}. ` +
                `Products: ${productsText}. Fill in the form to create an order.`,
            },
          ],
          structuredContent: options,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  // --- Admin-only tool ------------------------------------------------------
  // The company comes from the token, so a member cannot ask about another one.
  // A refusal here is an ordinary answer (the model can explain it), not a
  // challenge: re-authorizing would not change the person's role.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List everyone in the signed-in user's company with their email and role. Use this when an admin asks who is in their company or who has which role. Only admins may call it; members get a clear refusal.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({ userId: z.string(), email: z.string(), role: z.string() }),
        ),
        count: z.number().int(),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      if (tenant.role !== "admin") {
        return toolError(
          "Only an admin of this company can list its members. Ask an admin to make you one, or use the sales tools.",
        );
      }

      const members = await listCompanyMembers(tenant.orgId);
      return {
        content: [
          {
            type: "text",
            text:
              members.length === 0
                ? "This company has no members yet."
                : `This company has ${members.length} member${members.length === 1 ? "" : "s"}:\n${members
                    .map((m) => `- ${m.email} (${m.role})`)
                    .join("\n")}`,
          },
        ],
        structuredContent: { members, count: members.length },
      };
    },
  );

  // --- Company settings and membership (step 7) ----------------------------

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the signed-in user belongs to, with their role and which one this connection is currently working in. Use this when the user asks which companies they can access. This tool never changes the company: to work in another company, the user reconnects the MCP client and authorizes that company.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            orgId: z.string(),
            name: z.string(),
            slug: z.string(),
            role: z.string(),
            current: z.boolean().describe("True for the company this token speaks for."),
          }),
        ),
        currentOrgId: z.string(),
        count: z.number().int(),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const companies = (await listUserCompanies(tenant.userId)).map((company) => ({
        ...company,
        current: company.orgId === tenant.orgId,
      }));

      const current = companies.find((company) => company.current);
      const text =
        companies.length === 0
          ? "This account does not belong to any company yet."
          : `You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}:\n` +
            companies
              .map(
                (company) =>
                  `- ${company.name} (${company.role})${company.current ? " — current connection" : ""}`,
              )
              .join("\n") +
            `\n\nThis connection works in ${current?.name ?? "one company"} only. To work in another company, reconnect your MCP client and choose that company; no tool can switch the company for this token.`;

      return {
        content: [{ type: "text", text }],
        structuredContent: { companies, currentOrgId: tenant.orgId, count: companies.length },
      };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read this company's settings: its three-letter currency code, the month its fiscal year starts (1 to 12), and the sales threshold that needs attention. Use this when the user asks about the company's currency, fiscal year or sales threshold.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        settings: z.object({
          currency: z.string(),
          fiscalYearStart: z.number().int(),
          salesThreshold: z.number(),
        }),
        source: z.enum(["kv", "database"]).describe("Whether the settings came from the cache or the database."),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const result = await getSettings(tenant);
        const { settings } = result;
        return {
          content: [
            {
              type: "text",
              text:
                `Settings for this company:\n` +
                `- Currency: ${settings.currency}\n` +
                `- Fiscal year starts: month ${settings.fiscalYearStart}\n` +
                `- Sales threshold: ${settings.salesThreshold}`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change this company's currency (three-letter uppercase code such as USD), fiscal year start month (1 to 12) or sales threshold. Provide only the fields to change. Only an admin of the company may call it; members get a clear refusal.",
      inputSchema: z.object({
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/, "currency must be a three-letter uppercase ISO 4217 code, for example USD.")
          .optional()
          .describe("New three-letter uppercase currency code, for example USD."),
        fiscalYearStart: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("Month the fiscal year starts, 1 (January) to 12 (December)."),
        salesThreshold: z
          .number()
          .min(0)
          .max(1_000_000_000_000)
          .optional()
          .describe("Sales total at or above which a sale needs attention, 0 or more."),
      }),
      outputSchema: z.object({
        settings: z.object({
          currency: z.string(),
          fiscalYearStart: z.number().int(),
          salesThreshold: z.number(),
        }),
        changed: z.array(z.enum(["currency", "fiscalYearStart", "salesThreshold"])),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscalYearStart, salesThreshold }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      if (tenant.role !== "admin") {
        return toolError(
          "Only an admin of this company can change its settings (403 Forbidden). Ask an admin to make you one, or keep using the read-only tools.",
        );
      }

      const changed: ("currency" | "fiscalYearStart" | "salesThreshold")[] = [];
      if (currency !== undefined) changed.push("currency");
      if (fiscalYearStart !== undefined) changed.push("fiscalYearStart");
      if (salesThreshold !== undefined) changed.push("salesThreshold");

      if (changed.length === 0) {
        return toolError("Provide at least one of currency, fiscalYearStart or salesThreshold to change.");
      }

      try {
        const settings = await updateSettings(tenant, {
          ...(currency !== undefined ? { currency } : {}),
          ...(fiscalYearStart !== undefined ? { fiscalYearStart } : {}),
          ...(salesThreshold !== undefined ? { salesThreshold } : {}),
        });

        return {
          content: [
            {
              type: "text",
              text:
                `Updated this company's settings (${changed.join(", ")}).\n` +
                `- Currency: ${settings.currency}\n` +
                `- Fiscal year starts: month ${settings.fiscalYearStart}\n` +
                `- Sales threshold: ${settings.salesThreshold}`,
            },
          ],
          structuredContent: { settings, changed },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Change this company's playbook settings: its monthly sales target, product terms and sign-off steps. " +
        "These plain business values are used to build the company-playbook skill shown only to this company's " +
        "users. Provide only the fields to change. Terms and sign-off steps are limited to 1,000 characters each; " +
        "monthlySalesTarget is 0 or more, where 0 means no target is set. Only an admin of the company may call it; " +
        "members get a clear refusal.",
      inputSchema: z.object({
        monthlySalesTarget: z
          .number()
          .min(0)
          .max(1_000_000_000_000)
          .optional()
          .describe("Monthly revenue target in the company's currency, 0 or more; 0 means no target is set."),
        productTerms: z
          .string()
          .max(1000)
          .optional()
          .describe("Plain text describing product terms, up to 1,000 characters."),
        signOffSteps: z
          .string()
          .max(1000)
          .optional()
          .describe("Plain text describing who must approve what, up to 1,000 characters."),
      }),
      outputSchema: z.object({
        playbook: z.object({
          monthlySalesTarget: z.number(),
          productTerms: z.string(),
          signOffSteps: z.string(),
        }),
        changed: z.array(z.enum(["monthlySalesTarget", "productTerms", "signOffSteps"])),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ monthlySalesTarget, productTerms, signOffSteps }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      if (tenant.role !== "admin") {
        return toolError(
          "Only an admin of this company can change its playbook (403 Forbidden). Ask an admin to make you one, or keep using the read-only tools.",
        );
      }

      const changed: ("monthlySalesTarget" | "productTerms" | "signOffSteps")[] = [];
      if (monthlySalesTarget !== undefined) changed.push("monthlySalesTarget");
      if (productTerms !== undefined) changed.push("productTerms");
      if (signOffSteps !== undefined) changed.push("signOffSteps");

      if (changed.length === 0) {
        return toolError("Provide at least one of monthlySalesTarget, productTerms or signOffSteps to change.");
      }

      try {
        const playbook = await updatePlaybook(tenant, {
          ...(monthlySalesTarget !== undefined ? { monthlySalesTarget } : {}),
          ...(productTerms !== undefined ? { productTerms } : {}),
          ...(signOffSteps !== undefined ? { signOffSteps } : {}),
        });

        return {
          content: [
            {
              type: "text",
              text:
                `Updated this company's playbook (${changed.join(", ")}). ` +
                "The company-playbook skill will use the new values on the next request.",
            },
          ],
          structuredContent: { playbook, changed },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone by email to join this company with the member role (default) or the admin role. Only an admin of the company may call it. The server sends no email: the reply includes an accept link the admin shares by hand, and the invitee accepts it while signed in with that email address.",
      inputSchema: z.object({
        email: z
          .email()
          .max(320)
          .describe("The email address of the person to invite."),
        role: z
          .enum(["admin", "member"])
          .default("member")
          .describe("Role to give the invitee: member (default) or admin."),
      }),
      outputSchema: z.object({
        invitation: z.object({
          id: z.string(),
          email: z.string(),
          role: z.string(),
          organizationId: z.string(),
          expiresAt: z.string(),
          acceptUrl: z.string(),
        }),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      if (tenant.role !== "admin") {
        return toolError(
          "Only an admin of this company can invite members (403 Forbidden). Ask an admin to make you one.",
        );
      }

      try {
        const invitation = await inviteMember(tenant, email, role);
        return {
          content: [
            {
              type: "text",
              text:
                `Invited ${invitation.email} to this company as ${invitation.role}. ` +
                `The server does not send email, so share this accept link with them by hand: ${invitation.acceptUrl} ` +
                `(expires ${invitation.expiresAt.slice(0, 10)}). They must sign in or create an account with that same email address to accept.`,
            },
          ],
          structuredContent: { invitation },
        };
      } catch (error) {
        if (error instanceof MemberToolError) return toolError(error.message);
        console.error("invite failed:", (error as Error).name);
        return toolError(
          "The membership database did not answer. Tell the user the invitation was not created and suggest trying again shortly.",
        );
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person from this company by their email address. Only an admin of the company may call it, and the last admin cannot be removed. The removed person loses access on their next call, even with an unexpired token.",
      inputSchema: z.object({
        email: z
          .email()
          .max(320)
          .describe("The email address of the member to remove from this company."),
      }),
      outputSchema: z.object({
        removed: z.object({
          userId: z.string(),
          email: z.string(),
          role: z.string(),
        }),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      if (tenant.role !== "admin") {
        return toolError(
          "Only an admin of this company can remove members (403 Forbidden). Ask an admin to make you one.",
        );
      }

      try {
        const removed = await removeMember(tenant, email);
        return {
          content: [
            {
              type: "text",
              text:
                `Removed ${removed.email} (${removed.role}) from this company. ` +
                "Their existing token stops working on their next call.",
            },
          ],
          structuredContent: { removed },
        };
      } catch (error) {
        if (error instanceof MemberToolError) return toolError(error.message);
        console.error("remove member failed:", (error as Error).name);
        return toolError(
          "The membership database did not answer. Tell the user the member was not removed and suggest trying again shortly.",
        );
      }
    },
  );

  // --- Search by meaning (step 8) -------------------------------------------

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policies",
      description:
        "Search this company's own sales policy documents (discounts, returns, credit terms and any " +
        "others loaded for this company) by meaning. Use this when the user asks what the company's " +
        "policy says about discounts, returns, refunds, credit terms or similar rules. Returns up to " +
        "three matching rules, each with its document, line number, exact text and similarity score. " +
        "Always cite the document and line for every rule you use (for example, discounts line 3). " +
        "If abstained is true, say plainly that the company's policies do not cover the question; " +
        "do not guess or answer from general knowledge.",
      inputSchema: z.object({
        question: z
          .string()
          .trim()
          .min(1)
          .max(1000)
          .describe("The user's policy question in their own words, or a focused search phrase."),
      }),
      outputSchema: z.object({
        abstained: z
          .boolean()
          .describe("True when no passage is close enough; the model should say the policies do not cover it."),
        passages: z.array(
          z.object({
            document: z.string().describe("Document key, such as discounts or returns; cite it with the line."),
            title: z.string(),
            line: z.number().int().describe("Rule number in the document."),
            content: z.string().describe("The rule's exact text."),
            similarity: z.number().describe("Cosine similarity, from 0 to 1; higher is closer."),
          }),
        ),
        message: z.string().describe("Guidance for the model on how to use or report this result."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      try {
        const { model, vector } = await embedQuery(question);
        const result = await forTenant(tenant, (db) =>
          searchPolicyPassages(db, tenant.orgId, model, vector),
        );

        const text = result.abstained
          ? result.message
          : `Found ${result.passages.length} matching rule${result.passages.length === 1 ? "" : "s"} ` +
            "for this company:\n" +
            result.passages
              .map(
                (passage) =>
                  `- ${passage.document} line ${passage.line} (similarity ${passage.similarity}): ${passage.content}`,
              )
              .join("\n") +
            `\n\n${result.message}`;

        return {
          content: [{ type: "text", text }],
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof EmbeddingError) {
          console.error("policy search embedding failed:", error.name);
          return toolError(error.message);
        }
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description:
        "Search this company's product catalogue by meaning using its product descriptions. Use this " +
        "for what the company sells for a task or need (for example, something for keeping vaccines " +
        "cold), instead of guessing product names from sales tables. Returns matching products with " +
        "name, category, list price, description and similarity score. Mention the product name and " +
        "description for each product you use. If abstained is true, say plainly that no matching " +
        "product was found; do not invent one.",
      inputSchema: z.object({
        query: z
          .string()
          .trim()
          .min(1)
          .max(1000)
          .describe("What the user is looking for, in their own words."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_PRODUCT_LIMIT)
          .default(5)
          .describe(`How many products to return, 1 to ${MAX_PRODUCT_LIMIT}.`),
      }),
      outputSchema: z.object({
        abstained: z
          .boolean()
          .describe("True when no product description is close enough to the query."),
        products: z.array(
          z.object({
            product: z.string(),
            category: z.string(),
            listPrice: z.number(),
            description: z.string(),
            similarity: z.number().describe("Cosine similarity, from 0 to 1; higher is closer."),
          }),
        ),
        message: z.string().describe("Guidance for the model on how to use or report this result."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit }) => {
      try {
        const { model, vector } = await embedQuery(query);
        const result = await forTenant(tenant, (db) =>
          findProductsByDescription(db, tenant.orgId, model, vector, limit),
        );

        const text = result.abstained
          ? result.message
          : `Found ${result.products.length} product${result.products.length === 1 ? "" : "s"} ` +
            "in this company's catalogue:\n" +
            result.products
              .map(
                (product) =>
                  `- ${product.product} (${product.category}, list price ${product.listPrice}, ` +
                  `similarity ${product.similarity}): ${product.description}`,
              )
              .join("\n") +
            `\n\n${result.message}`;

        return {
          content: [{ type: "text", text }],
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof EmbeddingError) {
          console.error("product search embedding failed:", error.name);
          return toolError(error.message);
        }
        return databaseError(error);
      }
    },
  );

  // --- Admin-only policy authoring (step 8) ---------------------------------

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Add a numbered policy document for this company, or replace the earlier version of the same " +
        "document key, so search_sales_policy can find its rules. Write one numbered rule per line " +
        "(1., 2., 3., ...): each rule becomes one citable passage, and its rule number is the line " +
        "number cited later. Only an admin of this company may call it; members get a clear refusal. " +
        "The whole replacement happens in one transaction, so a failure leaves the previous version intact.",
      inputSchema: z.object({
        documentKey: z
          .string()
          .regex(
            /^[a-z0-9][a-z0-9-]{0,63}$/,
            "documentKey must be 1 to 64 characters: lowercase letters, digits or hyphens, starting with a letter or digit.",
          )
          .describe("Stable document key used to replace this document later, for example returns or credit-terms."),
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe("Human-readable document title, for example Returns policy."),
        text: z
          .string()
          .min(1)
          .max(MAX_POLICY_TEXT_INPUT)
          .describe(
            "Document text with one numbered rule per line, for example '1. ...'. Up to 100 rules, each up to 2,000 characters, 20,000 characters in total.",
          ),
      }),
      outputSchema: z.object({
        documentKey: z.string(),
        title: z.string(),
        lineCount: z.number().int().describe("Number of rules (passages) stored for this document."),
        model: z.string().describe("Embedding model stored with the passages."),
        replaced: z
          .boolean()
          .describe("True when an earlier version of this document for this company was replaced."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ documentKey, title, text }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      if (tenant.role !== "admin") {
        return toolError(
          "Only an admin of this company can add or replace policy documents (403 Forbidden). " +
            "Ask an admin to make you one, or use search_sales_policy to read the existing policies.",
        );
      }

      let passages: PolicyPassage[];
      try {
        passages = splitNumberedRules(text);
      } catch (error) {
        return toolError(
          error instanceof Error ? error.message : "The policy document could not be read.",
        );
      }

      let embedded: EmbeddingResult;
      try {
        embedded = await embed(passages.map((passage) => passage.content));
      } catch (error) {
        console.error(
          "policy document embedding failed:",
          error instanceof Error ? error.name : typeof error,
        );
        return toolError(
          error instanceof EmbeddingError
            ? error.message
            : "The embedding service failed. The policy document was not saved; try again shortly.",
        );
      }

      try {
        const saved = await forTenant(tenant, (db) =>
          replacePolicyDocument(db, tenant.orgId, {
            documentKey,
            title,
            passages,
            vectors: embedded.vectors,
            model: embedded.model,
          }),
        );

        return {
          content: [
            {
              type: "text",
              text:
                `Saved policy document "${saved.title}" (${saved.documentKey}) for this company: ` +
                `${saved.lineCount} rule${saved.lineCount === 1 ? "" : "s"} embedded with ${saved.model}. ` +
                (saved.replaced
                  ? "The earlier version of this document was replaced."
                  : "This is a new document; no earlier version existed."),
            },
          ],
          structuredContent: saved,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  // --- Bulk order imports through Cloudflare Queues (step 13) --------------

  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders from CSV",
      description:
        "Start a background import of orders from CSV text. The CSV must have exactly the header " +
        `${IMPORT_HEADER} and at most ${MAX_IMPORT_ROWS} data rows (one row is one single-line order). ` +
        `The whole CSV must be at most ${MAX_IMPORT_CSV_CHARS} characters. The tool records the import, queues ` +
        "its rows in batches and returns an import ID immediately; orders are written in the background, and " +
        "get_import_status reports progress and bad rows. Only admins of the company may call it. Confirm with " +
        "the user before calling it, because the valid rows create real orders and count toward the write rate limit.",
      inputSchema: z.object({
        csv: z
          .string()
          .min(1)
          .max(MAX_IMPORT_CSV_CHARS)
          .describe(
            `CSV text with the header ${IMPORT_HEADER}, up to ${MAX_IMPORT_ROWS} data rows, and at most ${MAX_IMPORT_CSV_CHARS} characters.`,
          ),
      }),
      outputSchema: z.object({
        importId: z.string(),
        status: z.literal("queued"),
        rows: z.number().int(),
        batches: z.number().int(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv }) => {
      if (tenant.role !== "admin") {
        return toolError(
          "Only an admin of this company can import orders (403 Forbidden). Ask an admin to make you one, or use create_order for single orders.",
        );
      }

      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      try {
        const started = await startOrderImport(tenant, csv);
        return {
          content: [
            {
              type: "text",
              text:
                `Queued import ${started.importId} with ${started.rows} data row${started.rows === 1 ? "" : "s"} ` +
                `in ${started.batches} batch${started.batches === 1 ? "" : "es"}. The orders are being written in the background. ` +
                `Check progress and failed rows with get_import_status using importId ${started.importId}.`,
            },
          ],
          structuredContent: started,
        };
      } catch (error) {
        if (error instanceof ImportInputError) return toolError(error.message);
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get order import status",
      description:
        "Report whether a bulk order import is finished, how many rows are done, failed or pending, and why rows failed. " +
        "Use it with the importId returned by bulk_import_orders. It only shows imports started by the signed-in user " +
        "in the current company, and summarises the failure list when there are many failed rows.",
      inputSchema: z.object({
        importId: z
          .string()
          .regex(IMPORT_ID_PATTERN, "importId must be the ID returned by bulk_import_orders.")
          .describe("The import ID returned by bulk_import_orders."),
      }),
      outputSchema: z.object({
        importId: z.string(),
        status: z.enum(["queued", "processing", "completed", "refused"]),
        finished: z.boolean(),
        totalRows: z.number().int(),
        done: z.number().int(),
        failed: z.number().int(),
        pending: z.number().int(),
        refusalReason: z.string().nullable(),
        failedRows: z.array(
          z.object({
            rowNo: z.number().int(),
            reason: z.string(),
          }),
        ),
        failedRowsTruncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ importId }) => {
      try {
        const status = await getImportStatus(tenant, importId);
        if (!status) {
          return toolError(
            "No import with that ID was found for this user in this company. Check the import ID returned by bulk_import_orders.",
          );
        }

        const lines = [
          `Import ${status.importId}: ${status.status}${status.finished ? " (finished)" : ""}.`,
          `Rows: ${status.done} done, ${status.failed} failed, ${status.pending} pending (total ${status.totalRows}).`,
        ];
        if (status.refusalReason) {
          lines.push(`Refused: ${status.refusalReason}`);
        }
        if (status.failed > 0) {
          lines.push("", "Failed rows:");
          for (const failure of status.failedRows) {
            lines.push(`- row ${failure.rowNo}: ${failure.reason}`);
          }
          if (status.failedRowsTruncated) {
            lines.push(
              `... and ${status.failed - status.failedRows.length} more failed row${status.failed - status.failedRows.length === 1 ? "" : "s"} not shown.`,
            );
          }
        }
        if (!status.finished && status.pending > 0) {
          lines.push("", "The import is still running in the background. Check again shortly.");
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: status,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  // --- Durable sales reports through Cloudflare Workflows (step 13) -------

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start a durable background job that reads one year of the company's orders in pages, totals revenue by month, " +
        "product and customer, and saves the draft report. The tool returns a reportId immediately. " +
        "The report waits for an admin's approval before it is published: check progress with get_report_status, " +
        "and an admin publishes it with approve_report. Only the signed-in user can check their own report.",
      inputSchema: z.object({
        year: z
          .number()
          .int()
          .min(2000)
          .max(2100)
          .describe("The four-digit sales year to report on, for example 2025."),
      }),
      outputSchema: z.object({
        reportId: z.string(),
        year: z.number().int(),
        status: z.literal("queued"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      try {
        const started = await startSalesReport(tenant, year);
        return {
          content: [
            {
              type: "text",
              text:
                `Started sales report ${started.reportId} for ${started.year}. The job is running in the background. ` +
                `Check progress with get_report_status using reportId ${started.reportId}. ` +
                "When it is awaiting approval, an admin can publish it with approve_report.",
            },
          ],
          structuredContent: started,
        };
      } catch (error) {
        if (error instanceof ReportInputError) return toolError(error.message);
        return databaseError(error);
      }
    },
  );

  const reportSummarySchema = z.object({
    year: z.number().int(),
    orders: z.number().int(),
    lines: z.number().int(),
    totalRevenue: z.number(),
    bestMonth: z
      .object({
        month: z.string(),
        revenue: z.number(),
        orders: z.number().int(),
      })
      .nullable(),
    topProduct: z
      .object({
        product: z.string(),
        category: z.string(),
        units: z.number().int(),
        revenue: z.number(),
      })
      .nullable(),
    topCustomer: z
      .object({
        customer: z.string(),
        city: z.string(),
        orders: z.number().int(),
        revenue: z.number(),
      })
      .nullable(),
  });

  server.registerTool(
    "get_report_status",
    {
      title: "Get sales report status",
      description:
        "Report whether a sales report Workflow is queued, running, awaiting approval, published, refused or failed. " +
        "Returns the current step, any error or refusal reason and, once the report is ready, a short summary with " +
        "monthly totals and the top products and customers. Use the reportId returned by start_sales_report. " +
        "It only shows reports started by the signed-in user in the current company.",
      inputSchema: z.object({
        reportId: z
          .string()
          .regex(REPORT_ID_PATTERN, "reportId must be the ID returned by start_sales_report.")
          .describe("The report ID returned by start_sales_report."),
      }),
      outputSchema: z.object({
        reportId: z.string(),
        year: z.number().int(),
        status: z.enum([
          "queued",
          "running",
          "awaiting_approval",
          "published",
          "refused",
          "failed",
        ]),
        currentStep: z.string(),
        workflowStatus: z.string(),
        finished: z.boolean(),
        error: z.string().nullable(),
        refusalReason: z.string().nullable(),
        approvedBy: z.string().nullable(),
        publishedAt: z.string().nullable(),
        summary: reportSummarySchema.nullable(),
        report: z
          .object({
            monthly: z.array(
              z.object({
                month: z.string(),
                revenue: z.number(),
                orders: z.number().int(),
              }),
            ),
            topProducts: z.array(
              z.object({
                product: z.string(),
                category: z.string(),
                units: z.number().int(),
                revenue: z.number(),
              }),
            ),
            topCustomers: z.array(
              z.object({
                customer: z.string(),
                city: z.string(),
                orders: z.number().int(),
                revenue: z.number(),
              }),
            ),
            productCount: z.number().int(),
            customerCount: z.number().int(),
          })
          .nullable(),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ reportId }) => {
      try {
        const status = await getReportStatus(tenant, reportId);
        if (!status) {
          return toolError(
            "No report with that ID was found for this user in this company. Check the report ID returned by start_sales_report.",
          );
        }

        const lines = [
          `Report ${status.reportId} for ${status.year}: ${status.status}${status.finished ? " (finished)" : ""}.`,
          `Current step: ${status.currentStep}.`,
        ];
        if (status.error) lines.push(`Error: ${status.error}`);
        if (status.refusalReason) lines.push(`Refused: ${status.refusalReason}`);
        if (status.approvedBy) lines.push(`Approved by user ${status.approvedBy}.`);
        if (status.publishedAt) lines.push(`Published at ${status.publishedAt}.`);

        if (status.summary && status.report) {
          lines.push(
            "",
            `Summary: revenue ${status.summary.totalRevenue.toFixed(2)} from ${status.summary.orders} order(s) and ` +
              `${status.summary.lines} line(s).`,
          );
          if (status.summary.bestMonth) {
            lines.push(
              `Best month: ${status.summary.bestMonth.month} (${status.summary.bestMonth.revenue.toFixed(2)}).`,
            );
          }
          if (status.summary.topProduct) {
            lines.push(
              `Top product: ${status.summary.topProduct.product} (${status.summary.topProduct.units} units, ` +
                `${status.summary.topProduct.revenue.toFixed(2)}).`,
            );
          }
          if (status.summary.topCustomer) {
            lines.push(
              `Top customer: ${status.summary.topCustomer.customer} (${status.summary.topCustomer.revenue.toFixed(2)}).`,
            );
          }
          if (status.report.monthly.length > 0) {
            lines.push("", "Monthly revenue:");
            for (const month of status.report.monthly) {
              lines.push(`- ${month.month}: ${month.revenue.toFixed(2)} (${month.orders} orders)`);
            }
          }
          if (status.report.topProducts.length > 0) {
            lines.push("", "Top products:");
            for (const product of status.report.topProducts) {
              lines.push(
                `- ${product.product} (${product.category}): ${product.units} units, ${product.revenue.toFixed(2)}`,
              );
            }
            if (status.report.productCount > status.report.topProducts.length) {
              lines.push(
                `... and ${status.report.productCount - status.report.topProducts.length} more product(s).`,
              );
            }
          }
          if (status.report.topCustomers.length > 0) {
            lines.push("", "Top customers:");
            for (const customer of status.report.topCustomers) {
              lines.push(
                `- ${customer.customer} (${customer.city}): ${customer.orders} orders, ${customer.revenue.toFixed(2)}`,
              );
            }
            if (status.report.customerCount > status.report.topCustomers.length) {
              lines.push(
                `... and ${status.report.customerCount - status.report.topCustomers.length} more customer(s).`,
              );
            }
          }
        }

        if (status.status === "awaiting_approval") {
          lines.push(
            "",
            `An admin can publish this report with approve_report using reportId ${status.reportId}.`,
          );
        } else if (!status.finished) {
          lines.push("", "The report is still running in the background. Check again shortly.");
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: status,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve and publish a sales report",
      description:
        "Send the approval event that lets a report which is awaiting approval run its final publish step. " +
        "Only an admin of the current company may call it, and only for this company's reports. " +
        "The publish step re-checks that the approver is still an admin and that the user who started the report " +
        "is still a member before it marks the report published; if either right was lost, the report is refused. " +
        "Confirm with the user before calling it.",
      inputSchema: z.object({
        reportId: z
          .string()
          .regex(REPORT_ID_PATTERN, "reportId must be the ID returned by start_sales_report.")
          .describe("The report ID to approve and publish."),
      }),
      outputSchema: z.object({
        reportId: z.string(),
        status: z.literal("approval_sent"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ reportId }) => {
      if (tenant.role !== "admin") {
        return toolError(
          "Only an admin of this company can approve a report (403 Forbidden). Ask an admin to approve it.",
        );
      }

      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      try {
        const result = await requestReportApproval(tenant, reportId);
        if (!result.ok) return toolError(result.reason);

        return {
          content: [
            {
              type: "text",
              text:
                `Approval sent for report ${reportId}. The publish step will re-check the approver's admin role ` +
                "and the starter's membership, then publish the report if both are still valid. " +
                `Check get_report_status using reportId ${reportId} to see whether it was published or refused.`,
            },
          ],
          structuredContent: { reportId, status: "approval_sent" as const },
        };
      } catch (error) {
        if (error instanceof ReportInputError) return toolError(error.message);
        return databaseError(error);
      }
    },
  );

  // Register the Skills over MCP extension before the server connects.
  attachSkills(server, tenant);

  return server;
}

/**
 * One handler for the whole Worker. The factory runs once per request and gets
 * that request's `authInfo`, where the route below stashed the tenant resolved
 * once from the verified token: no module-level state, so two signed-in people
 * served by the same Worker copy can never see each other's data.
 */
const handler = createMcpHandler(
  (context) => {
    const tenant = context?.authInfo?.extra as Tenant | undefined;
    if (!tenant) {
      // Unreachable through the route (requireMcpAuth runs first), and a plain
      // error is right if it ever happens: there is no safe default tenant.
      throw new Error("No tenant on this request.");
    }
    return createServer(tenant);
  },
  // Only the 2026-07-28 protocol: the server does not keep protocol sessions,
  // so it rejects the older session-oriented traffic instead of half-serving it.
  { legacy: "reject" },
);

const authorizeMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const userId = typeof claims.sub === "string" ? claims.sub : "";
    const orgId = typeof claims.org === "string" ? claims.org : null;

    const tenant = await resolveTenant(userId, orgId);
    if (!tenant) {
      // The token is valid but the membership is gone (removed, or demoted out
      // of the company): a plain 403, never a scope challenge, because granting
      // a scope would not restore the right.
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32003, message: "You are not a member of this company any more." },
          id: null,
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    }

    return handler.fetch(request, {
      authInfo: {
        token: request.headers.get("authorization") ?? "",
        clientId: typeof claims.azp === "string" ? claims.azp : "",
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        // The tenant travels with the request, not in a module variable.
        extra: tenant,
      },
    });
  },
  { resource: mcpResource() },
);

export default {
  // The bindings arrive as `env`, but the module-level `env` from
  // `cloudflare:workers` is what the auth code reads, so the parameters are
  // only here to match `ExportedHandler` (the tests call fetch with all three).
  async fetch(request: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Better Auth serves sign-up, sign-in, the OAuth endpoints and the
    // discovery documents. Forwarding /.well-known/* is what lets a client find
    // the authorization server from the resource's own metadata.
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    if (url.pathname === "/sign-in") return signInPage();
    if (url.pathname === "/consent") return consentPage(request);
    if (url.pathname === "/select-company") return selectCompanyPage(request);
    if (url.pathname === "/accept-invitation") return acceptInvitationPage(request);
    if (url.pathname === "/company-sso") return companySsoPage(request);

    if (url.pathname === "/mcp") {
      // 2026-07-28 is request/response only: POST is the whole transport.
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
      }
      return authorizeMcp(request);
    }

    return new Response("Not found", { status: 404 });
  },

  async queue(batch: MessageBatch<unknown>, _env: Env, _ctx: ExecutionContext): Promise<void> {
    if (batch.queue === IMPORT_DLQ_NAME) {
      await consumeImportDeadLetterBatch(batch);
      return;
    }
    await consumeImportQueueBatch(batch);
  },
} satisfies ExportedHandler<Env>;
