import { describe, expect, it } from "vitest";
import worker from "../src/index";

/**
 * One JSON-RPC call to greet, over the same wire a real client uses.
 *
 * We send `tools/call` directly, with no initialize handshake, because the
 * 2026-07-28 spec made remote MCP servers stateless. The SDK still answers,
 * and the reply arrives as Server-Sent Events, so the JSON sits on a `data:` line.
 */

type JsonRpcReply = {
  result?: {
    content: { type: string; text: string }[];
    structuredContent?: { greeting: string; name: string };
  };
  error?: { code: number; message: string };
};

async function callGreet(name: string, id: number): Promise<JsonRpcReply> {
  const request = new Request("https://stockroom.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "greet", arguments: { name } },
    }),
  });

  // workers-types expects the edge-only cf properties on a real request; a
  // request built inside a test cannot have them, so narrow it to what fetch takes.
  const response = await worker.fetch(
    request as unknown as Parameters<typeof worker.fetch>[0],
    {} as Env,
    {} as ExecutionContext,
  );
  expect(response.status).toBe(200);

  const body = await response.text();
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  expect(dataLine, `no SSE data line in: ${body}`).toBeDefined();

  return JSON.parse(dataLine!.slice("data: ".length)) as JsonRpcReply;
}

describe("learn-mcp-step-01", () => {
  it("keeps 20 concurrent greet calls apart", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `Learner ${index}`);

    // Fired together on purpose: if the McpServer were built once at module
    // level, these calls would share one server and the names could cross over.
    const replies = await Promise.all(names.map((name, index) => callGreet(name, index)));

    replies.forEach((reply, index) => {
      const name = names[index]!;
      const expected = `Hello, ${name}! Welcome to Stockroom.`;

      expect(reply.error).toBeUndefined();
      expect(reply.result?.structuredContent?.name).toBe(name);
      expect(reply.result?.structuredContent?.greeting).toBe(expected);
      expect(reply.result?.content[0]?.text).toBe(expected);
    });
  });
});
