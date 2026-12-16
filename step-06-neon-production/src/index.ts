import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { auth, mcpResource } from "./auth";
import { consentPage, signInPage } from "./pages";
import { listCompanyMembers, resolveTenant, type Tenant } from "./orgs";
import { withDatabase } from "./db";
import { describeSchema } from "./schema";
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

const SERVER_NAME = "learn-mcp-step-06";

const MAX_LIMIT = 25;
const MAX_MONTHS = 36;

/** A tool error the model can act on, rather than a crash it cannot read. */
function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

/**
 * Turns a database failure into an answer the model can explain, and logs it so
 * the person operating the server sees the real cause.
 */
function databaseError(error: unknown) {
  console.error("query failed:", (error as Error).message);
  return toolError(
    "The sales database did not answer. This is a problem on the server, not in the question: " +
      "tell the user the data is temporarily unavailable and suggest trying again shortly.",
  );
}

const rowSchema = z.record(z.string(), z.unknown());

function createServer(tenant: Tenant) {
  const server = new McpServer({
    name: SERVER_NAME,
    version: "1.0.0",
  });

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
        const tables = await withDatabase((db) => describeSchema(db));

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
        const result = await withDatabase((db) =>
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
        const result = await withDatabase((db) => runComparison(db, question, tenant.orgId));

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

  return server;
}

/**
 * One handler for the whole Worker. The factory runs once per request and gets
 * that request's `authInfo`, where the route below stashed the tenant resolved
 * from the verified token: no module-level state, so two signed-in people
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

    if (url.pathname === "/mcp") {
      // 2026-07-28 is request/response only: POST is the whole transport.
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
      }
      return authorizeMcp(request);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
