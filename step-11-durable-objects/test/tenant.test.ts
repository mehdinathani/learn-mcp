import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { applyAuthSchema } from "./schema";
import worker from "../src/index";
import { auth, mcpResource } from "../src/auth";
import {
  resolveTenant,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
  type Tenant,
} from "../src/tenant";

/**
 * Per-request tenant context and its helpers (step 7, instruction 3).
 *
 * The pure helper tests prove names always carry the company. The request tests
 * use real signed tokens and the D1 membership table to prove that membership
 * and role are read fresh on every call, that no tool takes a company or user
 * ID as input, and that an argument naming another company is ignored or
 * refused.
 */

const PROTOCOL_VERSION = "2026-07-28";

type JsonRpcReply = {
  result?: {
    content?: { type: string; text?: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: { name: string; description?: string; inputSchema?: unknown }[];
  };
  error?: { code: number; message: string };
};

type Account = {
  userId: string;
  orgId: string;
  email: string;
  token: string;
};

const HELP_TENANT: Tenant = {
  orgId: "org-alpha",
  userId: "user-alpha",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

const OTHER_TENANT: Tenant = {
  orgId: "org-beta",
  userId: "user-beta",
  role: "member",
  tier: "enterprise",
  databaseBinding: "HYPERDRIVE_ENTERPRISE",
};

let admin: Account;
let member: Account;
let memberToken: string;
let other: Account;
let demoted: Account;
let removed: Account;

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

async function signUpAndGetToken(email: string, name: string): Promise<Account> {
  const signUp = await fetchWorker(
    new Request("http://localhost:5173/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:5173" },
      body: JSON.stringify({ email, password: "password123", name }),
    }),
  );
  expect(signUp.status).toBe(200);

  const { user } = (await signUp.json()) as { user: { id: string } };
  const membership = await env.AUTH_DB.prepare(
    "SELECT organizationId FROM member WHERE userId = ?1 LIMIT 1",
  )
    .bind(user.id)
    .first<{ organizationId: string }>();
  expect(membership, "sign-up should attach a personal company").toBeTruthy();

  const orgId = membership!.organizationId;
  return { userId: user.id, orgId, email, token: await mintToken(user.id, orgId) };
}

async function addMembership(orgId: string, userId: string, role: "admin" | "member") {
  await env.AUTH_DB.prepare(
    `INSERT INTO member (id, organizationId, userId, role, createdAt)
     VALUES (?1, ?2, ?3, ?4, ?5)`,
  )
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

async function rpcRequest(
  method: string,
  params: Record<string, unknown>,
  token: string,
  name?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (name !== undefined) headers["mcp-name"] = name;

  return fetchWorker(
    new Request("https://stockroom.test/mcp", {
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
    }),
  );
}

async function readReply(response: Response): Promise<JsonRpcReply> {
  const body = await response.text();
  if (body.trimStart().startsWith("{")) return JSON.parse(body) as JsonRpcReply;
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  expect(dataLine, `no JSON or SSE data line in: ${body}`).toBeDefined();
  return JSON.parse(dataLine!.slice("data: ".length)) as JsonRpcReply;
}

async function callTool(name: string, args: Record<string, unknown>, token: string) {
  const response = await rpcRequest("tools/call", { name, arguments: args }, token, name);
  if (response.status !== 200) return { response, reply: {} as JsonRpcReply };
  return { response, reply: await readReply(response) };
}

/** Collects every property name declared anywhere in a JSON schema. */
function collectPropertyNames(schema: unknown, out: string[]): void {
  if (!schema || typeof schema !== "object") return;
  const node = schema as Record<string, unknown>;

  if (node.properties && typeof node.properties === "object") {
    for (const [key, value] of Object.entries(node.properties as Record<string, unknown>)) {
      out.push(key);
      collectPropertyNames(value, out);
    }
  }
  if (node.items && typeof node.items === "object") collectPropertyNames(node.items, out);
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const branches = node[key];
    if (Array.isArray(branches)) for (const branch of branches) collectPropertyNames(branch, out);
  }
  if (node.additionalProperties && typeof node.additionalProperties === "object") {
    collectPropertyNames(node.additionalProperties, out);
  }
}

describe("tenant helpers", () => {
  it("builds company-scoped KV keys", () => {
    expect(tenantKey(HELP_TENANT, "settings")).toBe("org:org-alpha:settings");
    expect(tenantKey(HELP_TENANT, "user", "draft")).toBe("org:org-alpha:user:draft");

    // Same parts, different company: never the same key.
    expect(tenantKey(OTHER_TENANT, "settings")).toBe("org:org-beta:settings");
    expect(tenantKey(OTHER_TENANT, "settings")).not.toBe(tenantKey(HELP_TENANT, "settings"));

    expect(() => tenantKey(HELP_TENANT)).toThrow(/at least one key part/);
    expect(() => tenantKey(HELP_TENANT, "")).toThrow(/non-empty/);
    expect(() => tenantKey(HELP_TENANT, "bad:part")).toThrow(/without ':'/);
  });

  it("names Durable Objects by company and user", () => {
    expect(tenantObjectName(HELP_TENANT)).toBe("org:org-alpha:user:user-alpha");
    expect(tenantObjectName(OTHER_TENANT)).toBe("org:org-beta:user:user-beta");

    // Same user in two companies gets different objects.
    expect(tenantObjectName({ ...HELP_TENANT, orgId: "org-gamma" })).not.toBe(
      tenantObjectName(HELP_TENANT),
    );
    expect(() => tenantObjectName({ ...HELP_TENANT, userId: "  " })).toThrow(/userId/);
  });

  it("builds the minimal envelope for background work", () => {
    const envelope = tenantEnvelope(HELP_TENANT, "request-1");
    expect(envelope).toEqual({
      orgId: "org-alpha",
      userId: "user-alpha",
      requestId: "request-1",
    });
    // No role or tier: handlers re-check those against the database when work runs.
    expect(Object.keys(envelope).sort()).toEqual(["orgId", "requestId", "userId"]);

    const first = tenantEnvelope(OTHER_TENANT);
    const second = tenantEnvelope(OTHER_TENANT);
    expect(first.requestId).toBeTruthy();
    expect(first.requestId).not.toBe(second.requestId);
    expect(first.orgId).toBe("org-beta");
    expect(first.userId).toBe("user-beta");

    expect(() => tenantEnvelope(HELP_TENANT, "  ")).toThrow(/requestId/);
  });
});

describe("one tenant context per request", () => {
  beforeAll(async () => {
    await applyAuthSchema(env.AUTH_DB);

    admin = await signUpAndGetToken("tenant-admin@test.test", "Tenant Admin");
    member = await signUpAndGetToken("tenant-member@test.test", "Tenant Member");
    other = await signUpAndGetToken("tenant-other@test.test", "Tenant Other");
    demoted = await signUpAndGetToken("tenant-demoted@test.test", "Tenant Demoted");
    removed = await signUpAndGetToken("tenant-removed@test.test", "Tenant Removed");

    // The member belongs to the admin's company as a member, in addition to
    // their own personal company from sign-up.
    await addMembership(admin.orgId, member.userId, "member");
    memberToken = await mintToken(member.userId, admin.orgId);
  });

  afterAll(async () => {
    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE userId = ?1 AND organizationId = ?2",
    )
      .bind(member.userId, admin.orgId)
      .run()
      .catch(() => {});
  });

  it("resolves org, user, role, tier and binding from the membership table", async () => {
    expect(await resolveTenant(admin.userId, admin.orgId)).toEqual({
      orgId: admin.orgId,
      userId: admin.userId,
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });

    expect(await resolveTenant(member.userId, admin.orgId)).toEqual({
      orgId: admin.orgId,
      userId: member.userId,
      role: "member",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });

    // No membership row for that company, or no company claim at all.
    expect(await resolveTenant(member.userId, other.orgId)).toBeNull();
    expect(await resolveTenant(admin.userId, null)).toBeNull();
  });

  it("refuses a member an admin tool, and reads the role fresh after a demotion", async () => {
    const asMember = await callTool("list_company_members", {}, memberToken);
    expect(asMember.response.status).toBe(200);
    expect(asMember.reply.result?.isError).toBe(true);
    expect(asMember.reply.result?.content?.[0]?.text).toContain("Only an admin");

    const before = await callTool("list_company_members", {}, demoted.token);
    expect(before.reply.result?.isError).toBeFalsy();
    const listed = before.reply.result?.structuredContent as unknown as {
      members: { userId: string; role: string }[];
    };
    expect(listed.members.some((person) => person.userId === demoted.userId && person.role === "admin")).toBe(
      true,
    );

    // Demote the admin without changing their token.
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE userId = ?1 AND organizationId = ?2",
    )
      .bind(demoted.userId, demoted.orgId)
      .run();

    const after = await callTool("list_company_members", {}, demoted.token);
    expect(after.response.status).toBe(200);
    expect(after.reply.result?.isError).toBe(true);
    expect(after.reply.result?.content?.[0]?.text).toContain("Only an admin");
    expect(after.reply.result?.structuredContent).toBeUndefined();

    expect((await resolveTenant(demoted.userId, demoted.orgId))?.role).toBe("member");
  });

  it("refuses a member add_policy_document with a clear error", async () => {
    const asMember = await callTool(
      "add_policy_document",
      {
        documentKey: "discounts",
        title: "Discounts policy",
        text: "1. Members may not change this policy.",
      },
      memberToken,
    );
    expect(asMember.response.status).toBe(200);
    expect(asMember.reply.result?.isError).toBe(true);
    expect(asMember.reply.result?.content?.[0]?.text).toContain("Only an admin");
    expect(asMember.reply.result?.structuredContent).toBeUndefined();
  });

  it("refuses a removed member's still-valid token on the next request", async () => {
    const before = await rpcRequest("tools/list", {}, removed.token);
    expect(before.status).toBe(200);
    await before.text();

    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE userId = ?1 AND organizationId = ?2",
    )
      .bind(removed.userId, removed.orgId)
      .run();

    const after = await rpcRequest("tools/list", {}, removed.token);
    expect(after.status).toBe(403);
    const body = (await after.json()) as { error?: { message?: string } };
    expect(body.error?.message).toContain("not a member");
    expect(await resolveTenant(removed.userId, removed.orgId)).toBeNull();
  });

  it("refuses a token naming a company the user does not belong to", async () => {
    const foreignToken = await mintToken(member.userId, other.orgId);
    const response = await rpcRequest("tools/list", {}, foreignToken);
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error?: { message?: string } };
    expect(body.error?.message).toContain("not a member");
  });

  it("never declares or accepts a company or user ID as tool input", async () => {
    const response = await rpcRequest("tools/list", {}, admin.token);
    expect(response.status).toBe(200);
    const listed = await readReply(response);
    const tools = listed.result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);

    const forbidden = new Set([
      "orgid",
      "organizationid",
      "tenantid",
      "companyid",
      "userid",
      "tenant",
      "company",
    ]);
    const propertyNames: string[] = [];
    for (const tool of tools) collectPropertyNames(tool.inputSchema, propertyNames);
    expect(propertyNames.length).toBeGreaterThan(0);
    for (const property of propertyNames) {
      const normalised = property.replace(/[_-]/g, "").toLowerCase();
      expect(forbidden.has(normalised), `${property} looks like a company or user argument`).toBe(
        false,
      );
    }

    // Passing another company's IDs as extra arguments is ignored or refused,
    // never obeyed: the reply contains only the caller's company.
    const spoofed = await callTool(
      "list_company_members",
      {
        orgId: other.orgId,
        org_id: other.orgId,
        organizationId: other.orgId,
        userId: other.userId,
        user_id: other.userId,
      },
      admin.token,
    );
    expect(spoofed.response.status).toBe(200);
    const replyText = JSON.stringify(spoofed.reply);
    expect(replyText).not.toContain(other.email);
    expect(replyText).not.toContain(other.userId);

    if (!spoofed.reply.result?.isError) {
      const data = spoofed.reply.result?.structuredContent as unknown as {
        members: { userId: string; email: string }[];
      };
      expect(data.members.some((person) => person.userId === admin.userId)).toBe(true);
      expect(data.members.some((person) => person.userId === other.userId)).toBe(false);
    }
  });
});
