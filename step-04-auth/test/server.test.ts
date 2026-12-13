import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import authSchema from "../migrations/0001_auth.sql?raw";
import worker from "../src/index";
import { auth, mcpResource } from "../src/auth";

/**
 * These tests talk to the Worker the way a real client does: JSON-RPC over the
 * same /mcp endpoint, with no initialize handshake (the 2026-07-28 spec made
 * remote MCP servers stateless) and a real access token, because step 4 no
 * longer serves anonymous callers.
 *
 * The token is signed by Better Auth's own JWT plugin (the `signJWT` endpoint),
 * so the test exercises the same trusted issuer the server verifies against.
 */

const PROTOCOL_VERSION = "2026-07-28";

type JsonRpcReply = {
  result?: {
    content: { type: string; text: string }[];
    structuredContent?: Record<string, unknown> & {
      id?: string;
      title?: string;
      text?: string;
      deletedId?: string;
      notes?: { id: string; title: string; updatedAt: string }[];
      count?: number;
    };
    isError?: boolean;
    tools?: {
      name: string;
      description?: string;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }[];
    resources?: { uri: string; name: string; description?: string; mimeType?: string }[];
    resourceTemplates?: { uriTemplate: string; name: string; description?: string }[];
    contents?: { uri: string; text?: string; mimeType?: string }[];
    prompts?: { name: string; description?: string; arguments?: { name: string; required?: boolean }[] }[];
    messages?: { role: string; content: { type: string; text?: string } }[];
  };
  error?: { code: number; message: string };
};

let accessToken = "";

async function fetchWorker(request: Request) {
  // workers-types expects the edge-only cf properties on a real request; a
  // request built inside a test cannot have them, so narrow it to what fetch takes.
  return worker.fetch(
    request as unknown as Parameters<typeof worker.fetch>[0],
    {} as Env,
    {} as ExecutionContext,
  );
}

/**
 * Signs up a person (which gives them a personal company) and returns an
 * access token bound to that company, exactly as the OAuth flow would.
 */
async function signUpAndGetToken(): Promise<string> {
  const signUp = await fetchWorker(
    new Request("http://localhost:5173/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:5173" },
      body: JSON.stringify({ email: "probe@test.test", password: "password123", name: "Probe" }),
    }),
  );
  expect(signUp.status).toBe(200);

  const { user } = (await signUp.json()) as { user: { id: string } };
  const membership = await env.AUTH_DB.prepare(
    "SELECT organizationId FROM member WHERE userId = ?1",
  )
    .bind(user.id)
    .first();
  expect(membership, "sign-up should attach a personal company").toBeTruthy();

  const context = await auth.$context;
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: user.id,
        org: (membership as { organizationId: string }).organizationId,
        azp: "vitest",
        scope: "openid profile email",
        iss: context.baseURL,
        aud: mcpResource(),
      },
    },
  });

  return token;
}

beforeAll(async () => {
  // The migrations are shipped to Cloudflare, not run automatically against a
  // fresh local D1, so the test database needs the auth schema first.
  await env.AUTH_DB.exec(authSchema);
  accessToken = await signUpAndGetToken();
});

async function rpc(
  method: string,
  params: Record<string, unknown>,
  id = 1,
  name?: string,
): Promise<JsonRpcReply> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${accessToken}`,
    // The 2026-07-28 binding names the version and method in headers, and the
    // envelope's version and capabilities in params, so a proxy can reject
    // mismatched traffic before it reaches the server.
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (name !== undefined) headers["mcp-name"] = name;

  const request = new Request("https://stockroom.test/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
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
  expect(response.status).toBe(200);

  const body = await response.text();
  // A single reply may arrive as JSON or as one Server-Sent Event.
  if (body.trimStart().startsWith("{")) return JSON.parse(body) as JsonRpcReply;

  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  expect(dataLine, `no JSON or SSE data line in: ${body}`).toBeDefined();

  return JSON.parse(dataLine!.slice("data: ".length)) as JsonRpcReply;
}

function callTool(name: string, args: Record<string, unknown>, id = 1) {
  return rpc("tools/call", { name, arguments: args }, id, name);
}

describe("learn-mcp-step-04 notes", () => {
  it("saves a note, reads it back, lists it, then deletes it", async () => {
    const created = await callTool("create_note", {
      title: "Call Rana about the delivery",
      text: "Rana wants the paper order moved to Thursday morning.",
    });

    expect(created.error).toBeUndefined();
    expect(created.result?.isError).toBeFalsy();
    const id = created.result?.structuredContent?.id;
    expect(typeof id).toBe("string");

    const read = await callTool("get_note", { id });
    expect(read.result?.structuredContent?.text).toContain("Thursday morning");
    expect(read.result?.content[0]?.text).toContain("Call Rana about the delivery");

    const listed = await callTool("list_notes", {});
    expect(listed.result?.structuredContent?.count).toBe(1);
    expect(listed.result?.structuredContent?.notes?.[0]?.id).toBe(id);
    // The list is for choosing a note, so it carries no note text.
    expect(JSON.stringify(listed.result?.structuredContent)).not.toContain("Thursday morning");

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result?.structuredContent?.deletedId).toBe(id);

    const gone = await callTool("get_note", { id });
    expect(gone.result?.isError).toBe(true);
    expect(gone.result?.content[0]?.text).toContain("list_notes");
  });

  it("returns an error the model can recover from when a note is missing", async () => {
    const missing = await callTool("get_note", { id: crypto.randomUUID() });

    expect(missing.result?.isError).toBe(true);
    expect(missing.result?.content[0]?.text).toContain("no note with id");
    expect(missing.result?.content[0]?.text).toContain("list_notes");
  });

  it("keeps 20 concurrent creates apart", async () => {
    const titles = Array.from({ length: 20 }, (_, index) => `Order note ${index}`);

    // Fired together on purpose: if a server or a cache were shared between
    // requests, these writes would land on top of each other.
    const created = await Promise.all(
      titles.map((title, index) =>
        callTool("create_note", { title, text: `Text for note ${index}` }, index),
      ),
    );

    created.forEach((reply, index) => {
      expect(reply.result?.isError).toBeFalsy();
      expect(reply.result?.structuredContent?.title).toBe(titles[index]);
    });

    const ids = created.map((reply) => reply.result?.structuredContent?.id);
    expect(new Set(ids).size).toBe(20);

    const listed = await callTool("list_notes", { limit: 50 });
    expect(listed.result?.structuredContent?.count).toBe(20);
    expect(listed.result?.structuredContent?.notes?.map((note) => note.title).sort()).toEqual(
      [...titles].sort(),
    );
  });

  it("publishes each note as a note:// resource and reads it back", async () => {
    const created = await callTool("create_note", {
      title: "Bank details",
      text: "The new IBAN is PK00 0000 1111 2222.",
    });
    const id = created.result?.structuredContent?.id;

    // The template is what tells the client how note addresses are shaped.
    const templates = await rpc("resources/templates/list", {});
    expect(templates.result?.resourceTemplates?.map((template) => template.uriTemplate)).toContain(
      "note://{id}",
    );

    // Listing resources is the host's job, so the list has to be readable
    // without a tool call.
    const listed = await rpc("resources/list", {});
    const resource = listed.result?.resources?.find((entry) => entry.uri === `note://${id}`);
    expect(resource?.name).toBe("Bank details");
    expect(resource?.mimeType).toBe("text/plain");

    const read = await rpc("resources/read", { uri: `note://${id}` }, 1, `note://${id}`);
    expect(read.result?.contents?.[0]?.text).toContain("PK00 0000 1111 2222");
    expect(read.result?.contents?.[0]?.uri).toBe(`note://${id}`);
  });

  it("answers a resource for a deleted note with an error, not empty text", async () => {
    const created = await callTool("create_note", { title: "Temporary", text: "Delete me." });
    const id = created.result?.structuredContent?.id;
    await callTool("delete_note", { id });

    const read = await rpc("resources/read", { uri: `note://${id}` }, 1, `note://${id}`);

    expect(read.error, "a missing resource should be a protocol error").toBeDefined();
    expect(JSON.stringify(read)).toContain(id);
  });

  it("offers a summarize_notes prompt whose messages point at the tools", async () => {
    const listed = await rpc("prompts/list", {});
    const prompt = listed.result?.prompts?.find((entry) => entry.name === "summarize_notes");

    expect(prompt).toBeDefined();
    expect(prompt?.description).toBeTruthy();
    // `tag` is optional: a person can summarize everything with no argument.
    expect(prompt?.arguments).toEqual([
      expect.objectContaining({ name: "tag", required: false }),
    ]);

    const filled = await rpc(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "Rana" } },
      1,
      "summarize_notes",
    );
    const text = filled.result?.messages?.map((message) => message.content.text).join("\n") ?? "";
    expect(text).toContain("Rana");
    expect(text).toContain("list_notes");
    expect(text).toContain("note://");
  });

  it("describes and annotates each tool, so the host can pick and permit it", async () => {
    const listed = await rpc("tools/list", {});
    const tools = listed.result?.tools ?? [];

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);

    for (const tool of tools) {
      // A description is a prompt: an empty one means the model has to guess.
      expect(tool.description, `${tool.name} has no description`).toBeTruthy();
    }

    const readTools = tools.filter((tool) => tool.name !== "create_note" && tool.name !== "delete_note");
    for (const tool of readTools) {
      expect(tool.annotations?.readOnlyHint, `${tool.name} should be read-only`).toBe(true);
    }

    const deleteTool = tools.find((tool) => tool.name === "delete_note");
    expect(deleteTool?.annotations?.destructiveHint).toBe(true);
    expect(deleteTool?.annotations?.readOnlyHint).toBe(false);
  });
});
