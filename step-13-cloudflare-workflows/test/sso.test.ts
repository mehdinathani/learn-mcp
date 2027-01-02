import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { applyAuthSchema } from "./schema";
import worker from "../src/index";
import { auth, mcpResource } from "../src/auth";

/**
 * Per-company single sign-on (step 7, instruction 6).
 *
 * The tests register a real OIDC provider through Better Auth's endpoint with
 * an admin's browser session, then run the sign-in and callback flow against a
 * fake identity provider whose token and JWKS endpoints are served by
 * replacing `fetch` for those two URLs. That exercises the real plugin:
 * discovery-free OIDC config, ID token verification, account creation, session
 * creation, membership provisioning and the company picker's active company.
 */

const PROTOCOL_VERSION = "2026-07-28";
const BASE_URL = "http://localhost:5173";
const RUN_ID = crypto.randomUUID().slice(0, 8);

const IDP_ISSUER = "https://idp.example.com";
const PROVIDER_ID = `acme-sso-${RUN_ID}`;
const DOMAIN = `acme-${RUN_ID}.example.com`;
const CLIENT_ID = `client-${RUN_ID}`;
const CLIENT_SECRET = `secret-${RUN_ID}`;
const STAFF_EMAIL = `staff-${RUN_ID}@${DOMAIN}`;
const STAFF_SUB = `sso-staff-${RUN_ID}`;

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
let memberToken: string;
let staffUserId = "";
let privateKey: CryptoKey;
let publicJwk: Record<string, unknown>;

async function fetchWorker(request: Request) {
  return worker.fetch(
    request as unknown as Parameters<typeof worker.fetch>[0],
    {} as Env,
    {} as ExecutionContext,
  );
}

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

async function postJson(path: string, body: Record<string, unknown>, cookie?: string) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    origin: BASE_URL,
  };
  if (cookie) headers.cookie = cookie;
  return fetchWorker(
    new Request(`${BASE_URL}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  );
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

async function idTokenFor(subject: string, email: string, name: string): Promise<string> {
  return new SignJWT({ email, email_verified: true, name })
    .setProtectedHeader({ alg: "RS256", kid: "sso-test-key" })
    .setIssuer(IDP_ISSUER)
    .setAudience(CLIENT_ID)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(privateKey);
}

/** Serves the fake IdP's token and JWKS endpoints for one callback. */
async function withFakeIdp<T>(idToken: string, run: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
    if (url === `${IDP_ISSUER}/token`) {
      return new Response(
        JSON.stringify({
          access_token: `access-${RUN_ID}`,
          token_type: "Bearer",
          expires_in: 3600,
          id_token: idToken,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === `${IDP_ISSUER}/jwks`) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function startSso(email: string): Promise<{
  url: URL;
  cookie: string;
}> {
  const response = await postJson("/api/auth/sign-in/sso", {
    email,
    callbackURL: "/select-company",
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { url?: string; redirect?: boolean };
  expect(body.redirect).toBe(true);
  expect(body.url).toBeTruthy();
  return { url: new URL(body.url!), cookie: cookiesFrom(response) };
}

async function finishSso(email: string, idToken: string): Promise<Response> {
  const started = await startSso(email);
  const state = started.url.searchParams.get("state");
  expect(state).toBeTruthy();
  const redirectUri = started.url.searchParams.get("redirect_uri");
  expect(redirectUri).toBe(`${BASE_URL}/api/auth/sso/callback/${PROVIDER_ID}`);

  return withFakeIdp(idToken, () =>
    fetchWorker(
      new Request(
        `${redirectUri}?code=code-${RUN_ID}&state=${encodeURIComponent(state!)}`,
        { headers: { cookie: started.cookie } },
      ),
    ),
  );
}

beforeAll(async () => {
  await applyAuthSchema(env.AUTH_DB);

  const keys = await generateKeyPair("RS256");
  privateKey = keys.privateKey;
  publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "sso-test-key",
    alg: "RS256",
    use: "sig",
  };

  admin = await signUp(`sso-admin-${RUN_ID}@test.test`, "SSO Admin");
  member = await signUp(`sso-member-${RUN_ID}@test.test`, "SSO Member");
  outsider = await signUp(`sso-outsider-${RUN_ID}@test.test`, "SSO Outsider");

  // The member acts in the admin's company as a plain member for this file.
  await addMembership(admin.orgId, member.userId, "member");
  await env.AUTH_DB.prepare("UPDATE session SET activeOrganizationId = ?1 WHERE userId = ?2")
    .bind(admin.orgId, member.userId)
    .run();
  memberToken = await mintToken(member.userId, admin.orgId);
}, 120_000);

afterAll(async () => {
  await env.AUTH_DB.prepare("DELETE FROM ssoProvider WHERE providerId = ?1")
    .bind(PROVIDER_ID)
    .run()
    .catch(() => {});

  const userIds = [admin.userId, member.userId, outsider.userId, staffUserId].filter(Boolean);
  const orgIds = [admin.orgId, member.orgId, outsider.orgId];
  for (const orgId of orgIds) {
    await env.AUTH_DB.prepare("DELETE FROM organization WHERE id = ?1").bind(orgId).run().catch(() => {});
    await env.AUTH_DB.prepare("DELETE FROM tenants WHERE org_id = ?1").bind(orgId).run().catch(() => {});
  }
  for (const userId of userIds) {
    await env.AUTH_DB.prepare("DELETE FROM user WHERE id = ?1").bind(userId).run().catch(() => {});
  }
}, 120_000);

describe("per-company single sign-on", () => {
  it("shows the SSO page only to admins and links a provider to their own company", async () => {
    const signedOut = await fetchWorker(new Request(`${BASE_URL}/company-sso`));
    expect(signedOut.status).toBe(200);
    expect(await signedOut.text()).toContain("Set up single sign-on");

    const memberPage = await fetchWorker(
      new Request(`${BASE_URL}/company-sso`, { headers: { cookie: member.cookie } }),
    );
    expect(memberPage.status).toBe(403);
    expect(await memberPage.text()).toContain("Only an admin can set up single sign-on");

    const adminPage = await fetchWorker(
      new Request(`${BASE_URL}/company-sso`, { headers: { cookie: admin.cookie } }),
    );
    expect(adminPage.status).toBe(200);
    const adminHtml = await adminPage.text();
    expect(adminHtml).toContain("Link identity provider");
    expect(adminHtml).toContain(admin.orgId);

    const providerBody = {
      providerId: PROVIDER_ID,
      issuer: IDP_ISSUER,
      domain: DOMAIN,
      organizationId: admin.orgId,
      oidcConfig: {
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        skipDiscovery: true,
        authorizationEndpoint: `${IDP_ISSUER}/authorize`,
        tokenEndpoint: `${IDP_ISSUER}/token`,
        jwksEndpoint: `${IDP_ISSUER}/jwks`,
        pkce: false,
      },
    };

    // A member of the company cannot register a provider.
    const memberRegister = await postJson("/api/auth/sso/register", providerBody, member.cookie);
    expect(memberRegister.status).toBe(403);

    // Nor can someone who is not a member of the company.
    const outsiderRegister = await postJson("/api/auth/sso/register", providerBody, outsider.cookie);
    expect(outsiderRegister.status).toBe(400);
    expect(((await outsiderRegister.json()) as { message?: string }).message).toContain(
      "not a member",
    );

    // The admin of the company can, and the provider row names the company.
    const registered = await postJson("/api/auth/sso/register", providerBody, admin.cookie);
    expect(registered.status).toBe(200);
    expect(await registered.json()).toMatchObject({
      providerId: PROVIDER_ID,
      redirectURI: `${BASE_URL}/api/auth/sso/callback/${PROVIDER_ID}`,
    });

    const row = await env.AUTH_DB.prepare(
      "SELECT organizationId, domain FROM ssoProvider WHERE providerId = ?1",
    )
      .bind(PROVIDER_ID)
      .first<{ organizationId: string; domain: string }>();
    expect(row).toMatchObject({ organizationId: admin.orgId, domain: DOMAIN });

    const listed = await fetchWorker(
      new Request(`${BASE_URL}/company-sso`, { headers: { cookie: admin.cookie } }),
    );
    const listedHtml = await listed.text();
    expect(listedHtml).toContain(PROVIDER_ID);
    expect(listedHtml).toContain(DOMAIN);
    // The client secret is never shown back on the page.
    expect(listedHtml).not.toContain(CLIENT_SECRET);
  });

  it("starts sign-in from the work email domain and refuses an unknown domain", async () => {
    const signInPage = await fetchWorker(new Request(`${BASE_URL}/sign-in`));
    const html = await signInPage.text();
    expect(html).toContain("Continue with SSO");
    expect(html).toContain("/api/auth/sign-in/sso");

    const started = await startSso(STAFF_EMAIL);
    expect(started.url.origin + started.url.pathname).toBe(`${IDP_ISSUER}/authorize`);
    expect(started.url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(started.url.searchParams.get("redirect_uri")).toBe(
      `${BASE_URL}/api/auth/sso/callback/${PROVIDER_ID}`,
    );
    expect(started.url.searchParams.get("login_hint")).toBe(STAFF_EMAIL);
    expect(started.url.searchParams.get("state")).toBeTruthy();

    const unknown = await postJson("/api/auth/sign-in/sso", {
      email: `someone@unknown-${RUN_ID}.example.com`,
      callbackURL: "/select-company",
    });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { message?: string }).message).toContain("No provider found");
  });

  it("signs a new staff member in through the provider and lands them in the company as a member", async () => {
    const idToken = await idTokenFor(STAFF_SUB, STAFF_EMAIL, "SSO Staff");
    const callback = await finishSso(STAFF_EMAIL, idToken);

    expect(callback.status).toBe(302);
    const location = callback.headers.get("location");
    expect(location).toBeTruthy();
    expect(new URL(location!, BASE_URL).pathname).toBe("/select-company");
    expect(cookiesFrom(callback)).toContain("better-auth");

    const user = await env.AUTH_DB.prepare("SELECT id, email FROM user WHERE email = ?1")
      .bind(STAFF_EMAIL)
      .first<{ id: string; email: string }>();
    expect(user?.email).toBe(STAFF_EMAIL);
    staffUserId = user!.id;

    const memberships = await env.AUTH_DB.prepare(
      "SELECT organizationId, role FROM member WHERE userId = ?1",
    )
      .bind(staffUserId)
      .all<{ organizationId: string; role: string }>();
    expect(memberships.results).toEqual([{ organizationId: admin.orgId, role: "member" }]);

    // A staff member who signs in through SSO lands in the company, not in a
    // new personal company of their own.
    const orgs = await env.AUTH_DB.prepare(
      "SELECT id FROM organization WHERE id != ?1 AND id IN (SELECT organizationId FROM member WHERE userId = ?2)",
    )
      .bind(admin.orgId, staffUserId)
      .all();
    expect(orgs.results).toEqual([]);

    const session = await env.AUTH_DB.prepare(
      "SELECT activeOrganizationId FROM session WHERE userId = ?1 ORDER BY createdAt DESC LIMIT 1",
    )
      .bind(staffUserId)
      .first<{ activeOrganizationId: string | null }>();
    expect(session?.activeOrganizationId).toBe(admin.orgId);

    // The member role is enforced by the tools, not just recorded in the table.
    const staffToken = await mintToken(staffUserId, admin.orgId);
    const listed = await callTool("list_my_companies", {}, staffToken);
    expect(listed.reply.result?.structuredContent).toMatchObject({
      count: 1,
      currentOrgId: admin.orgId,
    });
    const read = await callTool("get_company_settings", {}, staffToken);
    expect(read.reply.result?.isError).toBeFalsy();
    const refused = await callTool("update_company_settings", { currency: "GBP" }, staffToken);
    expect(refused.reply.result?.isError).toBe(true);
    expect(toolText(refused.reply)).toContain("Only an admin");
    expect(toolText(refused.reply)).toContain("403");
  });

  it("keeps a user's other companies and does not duplicate membership when they sign in through SSO again", async () => {
    // The staff member also belongs to another company, as its admin.
    await addMembership(outsider.orgId, staffUserId, "admin");

    const idToken = await idTokenFor(STAFF_SUB, STAFF_EMAIL, "SSO Staff");
    const callback = await finishSso(STAFF_EMAIL, idToken);
    expect(callback.status).toBe(302);

    const memberships = await env.AUTH_DB.prepare(
      `SELECT organizationId, role FROM member WHERE userId = ?1 ORDER BY organizationId`,
    )
      .bind(staffUserId)
      .all<{ organizationId: string; role: string }>();
    expect(memberships.results).toHaveLength(2);
    expect(memberships.results).toEqual(
      expect.arrayContaining([
        { organizationId: admin.orgId, role: "member" },
        { organizationId: outsider.orgId, role: "admin" },
      ]),
    );

    // The newest session is active in the company whose provider was used.
    const session = await env.AUTH_DB.prepare(
      "SELECT activeOrganizationId FROM session WHERE userId = ?1 ORDER BY createdAt DESC LIMIT 1",
    )
      .bind(staffUserId)
      .first<{ activeOrganizationId: string | null }>();
    expect(session?.activeOrganizationId).toBe(admin.orgId);

    // Each company still has its own role: admin in one, member in the other.
    const ownToken = await mintToken(staffUserId, outsider.orgId);
    const companies = await callTool("list_my_companies", {}, ownToken);
    expect(companies.reply.result?.structuredContent).toMatchObject({
      count: 2,
      currentOrgId: outsider.orgId,
    });

    const adminInOther = await callTool(
      "update_company_settings",
      { currency: "CAD" },
      ownToken,
    );
    expect(adminInOther.reply.result?.isError).toBeFalsy();

    const memberInAdmin = await callTool(
      "update_company_settings",
      { currency: "GBP" },
      await mintToken(staffUserId, admin.orgId),
    );
    expect(memberInAdmin.reply.result?.isError).toBe(true);
    expect(toolText(memberInAdmin.reply)).toContain("403");
  });
});
