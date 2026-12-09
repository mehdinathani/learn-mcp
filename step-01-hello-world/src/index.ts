import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

/**
 * A minimal remote MCP server for Stockroom.
 *
 * The handler is created ONCE, at module level, because it holds no request data.
 * For every request the handler calls createServer(), which builds a fresh
 * McpServer. That is what keeps concurrent users apart: one isolate serves many
 * requests, so anything kept at module scope would be shared between them.
 */

const SERVER_NAME = "learn-mcp-step-01";

function createServer() {
  const server = new McpServer({
    name: SERVER_NAME,
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet a person by name",
      description:
        "Greet a named person on behalf of Stockroom. Use this when the user asks you to greet someone, say hello to someone, or asks how Stockroom would welcome a person. Returns one short friendly sentence.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .max(100)
          .describe("The person's name, for example Ayesha or Mr. Khan. Not a full sentence."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting, name },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time in a time zone",
      description:
        "Get the current date and time in a named IANA time zone, such as Asia/Karachi or Europe/London. Use this for any question about the time now, today's date, or what time it is somewhere else. Defaults to UTC when the user does not say where.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("IANA time zone name, for example Asia/Karachi. Omit for UTC."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";

      try {
        const now = new Date();
        const formatted = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);

        return {
          content: [{ type: "text", text: `It is ${formatted} in ${zone}.` }],
          structuredContent: { timezone: zone, iso: now.toISOString(), formatted },
        };
      } catch {
        // An unknown zone is the user's mistake, not a crash: say what to fix.
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `"${zone}" is not a valid IANA time zone. Use a name like "Asia/Karachi", "Europe/London" or "UTC".`,
            },
          ],
        };
      }
    },
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler;
