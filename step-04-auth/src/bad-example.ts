import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * A deliberately BAD tool definition, kept for comparison only.
 *
 * Nothing calls this function, so the tool is never registered. Compare it with
 * the notes tools in src/index.ts, and read TOOL-DESIGN.md for why the good
 * version is chosen more often:
 *
 * - the name "notes" does not say what the tool does;
 * - there is no description, so the model has nothing to match the user's words
 *   against;
 * - the schema accepts anything, so a wrong call only fails after it runs;
 * - there are no annotations, so the host cannot tell a read from a deletion.
 */
export function registerBadNotesTool(server: McpServer) {
  server.registerTool(
    "notes",
    {
      title: "Notes",
      inputSchema: z.object({
        data: z.any(),
      }),
    },
    async () => ({ content: [{ type: "text", text: "ok" }] }),
  );
}
