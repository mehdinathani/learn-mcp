import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { applyAuthSchema } from "./schema";
import worker from "../src/index";
import { auth, mcpResource } from "../src/auth";
import { forTenant } from "../src/db";
import { tenantKey, type Tenant } from "../src/tenant";

/**
 * Company settings, members and the invitation accept page (step 7,
 * instruction 5).
 *
 * The tests use the real tools over /mcp and the real Better Auth endpoints, so
 * they prove the same path a client and a browser take. The settings cache is
 * the real KV binding, and the settings row is real Postgres under forced
 * row-level security.
 */

const PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost:5173";
const RUN_ID = crypto.randomUUID().slice(0, 8);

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
  cookie: string;
};

let admin: Account;
let member: Account;
let outsider: Account;
let invitee: Account;
let memberToken: string;
let inviteeToken: string;

async function fetchWorker(request: Request) {
  return worker.fetch(
    request as unknown as Parameters<typeof worker.fetch>[0],
    {} as Env,
    {} as ExecutionContext,
  );
}

/** The cookies a browser would keep from one response, as a `Cookie` header. */
function cookiesFrom(response: Response): string {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  return setCookies
    .map((cookie) => cookie.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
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
    cookie: cookiesFrom(response),
  };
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

function toolText(reply: JsonRpcReply): string {
  return reply.result?.content?.[0]?.text ?? "";
}

async function acceptPage(path: string, cookie?: string): Promise<Response> {
  return fetchWorker(
    new Request(`${BASE_URL}${path}`, {
      headers: cookie ? { cookie } : {},
    }),
  );
}

beforeAll(async () => {
  await applyAuthSchema(env.AUTH_DB);

  admin = await signUp(`settings-admin-${RUN_ID}@test.test`, "Settings Admin");
  member = await signUp(`settings-member-${RUN_ID}@test.test`, "Settings Member");
  outsider = await signUp(`settings-outsider-${RUN_ID}@test.test`, "Settings Outsider");
  invitee = await signUp(`settings-invitee-${RUN_ID}@test.test`, "Settings Invitee");

  // The member belongs to the admin's company as a member as well as to their
  // own personal company, so one user has two companies.
  await addMembership(admin.orgId, member.userId, "member");
  memberToken = await mintToken(member.userId, admin.orgId);
}, 120_000);

afterAll(async () => {
  const userIds = [admin.userId, member.userId, outsider.userId, invitee.userId];
  const orgIds = [admin.orgId, member.orgId, outsider.orgId, invitee.orgId];

  for (const orgId of [admin.orgId, member.orgId]) {
    await env.SETTINGS_KV.delete(tenantKey({ orgId }, "settings")).catch(() => {});
    await forTenant(orgId, (db) =>
      db.query("delete from company_settings where org_id = $1", [orgId]),
    ).catch(() => {});
  }

  for (const orgId of orgIds) {
    await env.AUTH_DB.prepare("DELETE FROM organization WHERE id = ?1").bind(orgId).run().catch(() => {});
    await env.AUTH_DB.prepare("DELETE FROM tenants WHERE org_id = ?1").bind(orgId).run().catch(() => {});
  }
  for (const userId of userIds) {
    await env.AUTH_DB.prepare("DELETE FROM user WHERE id = ?1").bind(userId).run().catch(() => {});
  }
}, 120_000);

describe("company settings", () => {
  it("reads defaults, then the cached copy, and writes as an admin", async () => {
    const first = await callTool("get_company_settings", {}, admin.token);
    expect(first.reply.result?.isError).toBeFalsy();
    expect(first.reply.result?.structuredContent).toMatchObject({
      settings: { currency: "USD", fiscalYearStart: 1, salesThreshold: 0 },
      source: "database",
    });

    const cached = await callTool("get_company_settings", {}, admin.token);
    expect(cached.reply.result?.structuredContent).toMatchObject({ source: "kv" });

    const updated = await callTool(
      "update_company_settings",
      { currency: "EUR", fiscalYearStart: 7, salesThreshold: 5000 },
      admin.token,
    );
    expect(updated.reply.result?.isError).toBeFalsy();
    expect(updated.reply.result?.structuredContent).toMatchObject({
      settings: { currency: "EUR", fiscalYearStart: 7, salesThreshold: 5000 },
      changed: ["currency", "fiscalYearStart", "salesThreshold"],
    });

    // The update cleared the key, so the next read comes from the database
    // again, and the one after that is the fresh cached copy.
    const afterUpdate = await callTool("get_company_settings", {}, admin.token);
    expect(afterUpdate.reply.result?.structuredContent).toMatchObject({
      settings: { currency: "EUR", fiscalYearStart: 7, salesThreshold: 5000 },
      source: "database",
    });
    const afterCache = await callTool("get_company_settings", {}, admin.token);
    expect(afterCache.reply.result?.structuredContent).toMatchObject({ source: "kv" });

    const key = tenantKey({ orgId: admin.orgId }, "settings");
    expect(await env.SETTINGS_KV.get(key, "json")).toMatchObject({
      currency: "EUR",
      fiscalYearStart: 7,
      salesThreshold: 5000,
    });

    // The member's own company has its own row and its own cache key.
    const memberOwn = await callTool(
      "get_company_settings",
      {},
      await mintToken(member.userId, member.orgId),
    );
    expect(memberOwn.reply.result?.structuredContent).toMatchObject({
      settings: { currency: "USD", fiscalYearStart: 1, salesThreshold: 0 },
      source: "database",
    });
    expect(await env.SETTINGS_KV.get(tenantKey({ orgId: member.orgId }, "settings"), "json")).toMatchObject({
      currency: "USD",
    });
  });

  it("keeps the settings row behind forced row-level security", async () => {
    // The connector can read the caller's row, but the same query under another
    // company's context returns nothing, even with the row's real org_id.
    const own = await forTenant(admin.orgId, (db) =>
      db.query("select currency from company_settings where org_id = $1", [admin.orgId]),
    );
    expect(own.rowCount).toBe(1);

    const foreign = await forTenant(member.orgId, (db) =>
      db.query("select currency from company_settings where org_id = $1", [admin.orgId]),
    );
    expect(foreign.rowCount).toBe(0);

    // A write that names another company fails the WITH CHECK clause.
    await expect(
      forTenant(member.orgId, (db) =>
        db.query(
          `insert into company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_by)
           values ($1, 'GBP', 1, 0, 'intruder')`,
          [admin.orgId],
        ),
      ),
    ).rejects.toThrow();
  });

  it("refuses a member's settings change with a clear forbidden answer", async () => {
    const refused = await callTool(
      "update_company_settings",
      { currency: "GBP" },
      memberToken,
    );
    expect(refused.response.status).toBe(200);
    expect(refused.reply.result?.isError).toBe(true);
    expect(toolText(refused.reply)).toContain("Only an admin");
    expect(toolText(refused.reply)).toContain("403");

    // The refused write changed nothing.
    const settings = await callTool("get_company_settings", {}, admin.token);
    expect(settings.reply.result?.structuredContent).toMatchObject({
      settings: { currency: "EUR" },
    });
  });
});

describe("companies and members", () => {
  it("lists the user's companies, marks the current one, and never switches", async () => {
    const listed = await callTool("list_my_companies", {}, memberToken);
    expect(listed.reply.result?.isError).toBeFalsy();

    const data = listed.reply.result?.structuredContent as unknown as {
      companies: { orgId: string; name: string; role: string; current: boolean }[];
      currentOrgId: string;
      count: number;
    };
    expect(data.count).toBe(2);
    expect(data.currentOrgId).toBe(admin.orgId);
    expect(data.companies.filter((company) => company.current).map((company) => company.orgId)).toEqual([
      admin.orgId,
    ]);
    expect(toolText(listed.reply)).toContain("reconnect");

    // The next call still acts in the same company: the list changed nothing.
    const settings = await callTool("get_company_settings", {}, memberToken);
    expect(settings.reply.result?.structuredContent).toMatchObject({
      settings: { currency: "EUR" },
    });
  });

  it("invites by email, lets only the matching signed-in account accept, then removes the member", async () => {
    const invited = await callTool(
      "invite_member",
      { email: invitee.email, role: "member" },
      admin.token,
    );
    expect(invited.reply.result?.isError).toBeFalsy();

    const invitation = (invited.reply.result?.structuredContent as unknown as {
      invitation: { id: string; email: string; role: string; acceptUrl: string; expiresAt: string };
    }).invitation;
    expect(invitation.email).toBe(invitee.email);
    expect(invitation.role).toBe("member");
    expect(invitation.acceptUrl).toContain("/accept-invitation?id=");
    expect(new Date(invitation.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(toolText(invited.reply)).toContain("does not send email");

    // A second invitation for the same address is refused while one is pending.
    const duplicate = await callTool("invite_member", { email: invitee.email }, admin.token);
    expect(duplicate.reply.result?.isError).toBe(true);
    expect(toolText(duplicate.reply)).toContain("already a pending invitation");

    // A member cannot invite or remove.
    for (const [tool, args] of [
      ["invite_member", { email: `nobody-${RUN_ID}@test.test` }],
      ["remove_member", { email: invitee.email }],
    ] as const) {
      const refused = await callTool(tool, args, memberToken);
      expect(refused.reply.result?.isError).toBe(true);
      expect(toolText(refused.reply)).toContain("Only an admin");
      expect(toolText(refused.reply)).toContain("403");
    }

    // A signed-out visitor gets a sign-in form, not the accept button.
    const signedOut = await acceptPage(`/accept-invitation?id=${encodeURIComponent(invitation.id)}`);
    expect(signedOut.status).toBe(200);
    const signedOutHtml = await signedOut.text();
    expect(signedOutHtml).toContain("Accept an invitation");
    expect(signedOutHtml).toContain("Create account");
    expect(signedOutHtml).not.toContain("Join ");

    // A signed-in account with another email is refused.
    const wrong = await acceptPage(
      `/accept-invitation?id=${encodeURIComponent(invitation.id)}`,
      outsider.cookie,
    );
    expect(wrong.status).toBe(403);
    expect(await wrong.text()).toContain("different email address");

    // The invited account sees the company and can accept.
    const right = await acceptPage(
      `/accept-invitation?id=${encodeURIComponent(invitation.id)}`,
      invitee.cookie,
    );
    expect(right.status).toBe(200);
    const rightHtml = await right.text();
    expect(rightHtml).toContain(invitee.email);
    expect(rightHtml).toContain("Accept");

    const accepted = await fetchWorker(
      new Request(`${BASE_URL}/api/auth/organization/accept-invitation`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: invitee.cookie,
          origin: BASE_URL,
        },
        body: JSON.stringify({ invitationId: invitation.id }),
      }),
    );
    expect(accepted.status).toBe(200);

    const membership = await env.AUTH_DB.prepare(
      "SELECT role FROM member WHERE organizationId = ?1 AND userId = ?2",
    )
      .bind(admin.orgId, invitee.userId)
      .first<{ role: string }>();
    expect(membership?.role).toBe("member");

    // The new member's token works in the company, and their own company list
    // now has two entries.
    inviteeToken = await mintToken(invitee.userId, admin.orgId);
    const companies = await callTool("list_my_companies", {}, inviteeToken);
    expect(companies.reply.result?.isError).toBeFalsy();
    expect(
      (companies.reply.result?.structuredContent as unknown as { count: number }).count,
    ).toBe(2);

    // Removing the last admin is refused.
    const lastAdmin = await callTool("remove_member", { email: admin.email }, admin.token);
    expect(lastAdmin.reply.result?.isError).toBe(true);
    expect(toolText(lastAdmin.reply)).toContain("last admin");

    // Remove the invited member, and their still-valid token stops on the next
    // call because the tenant resolver re-checks membership every request.
    const removed = await callTool("remove_member", { email: invitee.email }, admin.token);
    expect(removed.reply.result?.isError).toBeFalsy();
    expect(removed.reply.result?.structuredContent).toMatchObject({
      removed: { userId: invitee.userId, email: invitee.email, role: "member" },
    });

    const afterRemoval = await rpcRequest("tools/list", {}, inviteeToken);
    expect(afterRemoval.status).toBe(403);
    expect(((await afterRemoval.json()) as { error?: { message?: string } }).error?.message).toContain(
      "not a member",
    );
  });

  it("refuses an invitation that has already been used", async () => {
    // The invitation from the previous test is accepted, so the page says it is
    // not available rather than showing an accept button.
    const pending = await env.AUTH_DB.prepare(
      "SELECT id FROM invitation WHERE organizationId = ?1 AND email = ?2",
    )
      .bind(admin.orgId, invitee.email)
      .first<{ id: string }>();
    expect(pending).toBeTruthy();

    const page = await acceptPage(
      `/accept-invitation?id=${encodeURIComponent(pending!.id)}`,
      invitee.cookie,
    );
    expect(page.status).toBe(404);
    expect(await page.text()).toContain("not available");
  });
});
