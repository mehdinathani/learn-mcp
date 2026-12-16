import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import authSchema from "../migrations/0001_auth.sql?raw";
import worker from "../src/index";
import { auth, mcpResource } from "../src/auth";

/**
 * The real OAuth flow, not a hand-minted token.
 *
 * The other test file signs its own token with Better Auth's `signJWT`, which
 * proves /mcp verifies tokens but says nothing about the token a client
 * actually receives. This file walks the flow an MCP client walks, through the
 * authorization server's own endpoints, and checks the claims inside the
 * access token it is issued. That is the only way to see whether the company
 * really travels from sign-in to tool call: without it, `resolveTenant` finds
 * no company and /mcp answers 403.
 */

const BASE_URL = "http://localhost:5173";
const REDIRECT_URI = "https://client.test/callback";
const PROTOCOL_VERSION = "2026-07-28";

type JsonRpcReply = {
  result?: {
    tools?: { name: string }[];
    isError?: boolean;
    content?: { type: string; text: string }[];
  };
  error?: { code: number; message: string };
};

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

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** PKCE, exactly as a public MCP client does it. */
async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

function decodeJwt(token: string): Record<string, unknown> {
  const payload = token.split(".")[1];
  if (!payload) throw new Error("not a JWT");
  const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
  return JSON.parse(json) as Record<string, unknown>;
}

let sessionCookie = "";
let userId = "";
let orgId = "";

beforeAll(async () => {
  await env.AUTH_DB.exec(authSchema);

  const signUp = await fetchWorker(
    new Request(`${BASE_URL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL },
      body: JSON.stringify({
        email: "oauth-probe@test.test",
        password: "password123",
        name: "OAuth Probe",
      }),
    }),
  );
  expect(signUp.status).toBe(200);

  sessionCookie = cookiesFrom(signUp);
  expect(sessionCookie, "sign-up should start a session").not.toBe("");

  const body = (await signUp.json()) as { user: { id: string } };
  userId = body.user.id;

  const membership = await env.AUTH_DB.prepare(
    "SELECT organizationId FROM member WHERE userId = ?1",
  )
    .bind(userId)
    .first<{ organizationId: string }>();
  expect(membership).toBeTruthy();
  orgId = membership!.organizationId;
});

describe("the OAuth flow a real MCP client runs", () => {
  it("issues an access token that names the user's company, and /mcp accepts it", async () => {
    const clientId = "stockroom-oauth-test-client";
    const now = new Date().toISOString();

    // A client normally arrives through Client ID Metadata Documents. The
    // hand-inserted row is the same record a registered client would have, so
    // the flow below is the real one from here on.
    await env.AUTH_DB.prepare(
      `INSERT INTO oauthClient (id, clientId, name, redirectUris, tokenEndpointAuthMethod, createdAt, updatedAt)
       VALUES (?1, ?2, ?3, ?4, 'none', ?5, ?5)`,
    )
      .bind(crypto.randomUUID(), clientId, "OAuth test client", JSON.stringify([REDIRECT_URI]), now)
      .run();

    // mcp() only lets a client ask for the /mcp resource once it is linked to
    // it. The plugin seeds the resource row itself from its `resource` option
    // when the auth handler first runs, so look it up rather than inserting a
    // second one (identifier is unique). A hand-inserted client is not
    // registered, so its link row is ours to add, or authorize answers
    // invalid_target. The link is idempotent in case seeding happens later.
    const seeded = await env.AUTH_DB.prepare(
      `SELECT id FROM oauthResource WHERE identifier = ?1`,
    )
      .bind(mcpResource())
      .first<{ id: string }>();

    if (!seeded) {
      await env.AUTH_DB.prepare(
        `INSERT INTO oauthResource (id, identifier, name, createdAt) VALUES (?1, ?2, ?3, ?4)`,
      )
        .bind(crypto.randomUUID(), mcpResource(), "Stockroom MCP", now)
        .run();
    }

    // The link's `resourceId` column references `oauthResource.identifier`, not
    // its id, so it is bound to the /mcp URL itself.
    await env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO oauthClientResource (id, clientId, resourceId, createdAt)
       VALUES (?1, ?2, ?3, ?4)`,
    )
      .bind(crypto.randomUUID(), clientId, mcpResource(), now)
      .run();

    const { verifier, challenge } = await pkce();

    // 1. The client sends the person to the authorization endpoint. The signed
    //    session cookie stands in for having signed in already.
    const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: "openid profile email",
      state: "state-1",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: mcpResource(),
    }).toString();

    const authorize = await fetchWorker(
      new Request(authorizeUrl, { headers: { cookie: sessionCookie } }),
    );
    expect(authorize.status, await authorize.clone().text()).toBe(302);

    const consentUrl = new URL(authorize.headers.get("location") ?? "", BASE_URL);
    expect(consentUrl.pathname, `authorize sent us to ${consentUrl}`).toBe("/consent");
    const oauthQuery = consentUrl.search.slice(1);
    expect(oauthQuery).toContain("sig=");

    // 2. The person approves. This is the step that records the company as the
    //    consent's reference, which is what the token claim is built from.
    const consent = await fetchWorker(
      new Request(`${BASE_URL}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: sessionCookie, origin: BASE_URL },
        body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
      }),
    );
    expect(consent.status, await consent.clone().text()).toBe(200);

    const approved = (await consent.json()) as { url?: string };
    const code = new URL(approved.url ?? "").searchParams.get("code");
    expect(code, `no authorization code in ${approved.url}`).toBeTruthy();

    // 3. The client exchanges the code for tokens. The token endpoint takes a
    //    form body, as OAuth 2.1 requires.
    const tokenResponse = await fetchWorker(
      new Request(`${BASE_URL}/api/auth/oauth2/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: BASE_URL,
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code!,
          redirect_uri: REDIRECT_URI,
          client_id: clientId,
          code_verifier: verifier,
          resource: mcpResource(),
        }).toString(),
      }),
    );
    expect(tokenResponse.status, await tokenResponse.clone().text()).toBe(200);

    const tokens = (await tokenResponse.json()) as { access_token?: string };
    expect(tokens.access_token, "the token endpoint should issue an access token").toBeTruthy();

    // 4. The claim this step exists for: the company, from the session, not
    //    from anything the client chose.
    const claims = decodeJwt(tokens.access_token!);
    expect(claims.sub).toBe(userId);
    expect(claims.org).toBe(orgId);

    // 5. And the token really opens /mcp, which is what a signed-in user sees.
    const rpc = await fetchWorker(
      new Request("https://stockroom.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${tokens.access_token}`,
          "mcp-protocol-version": PROTOCOL_VERSION,
          "mcp-method": "tools/list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
    );
    expect(rpc.status).toBe(200);

    const text = await rpc.text();
    const reply = JSON.parse(
      text.trimStart().startsWith("{")
        ? text
        : (text.split("\n").find((line) => line.startsWith("data: "))?.slice(6) ?? "{}"),
    ) as JsonRpcReply;

    expect(reply.error).toBeUndefined();
    // The point of this test is the token, not the tools: any tool in the list
    // proves the call was served for this user's company.
    expect(reply.result?.tools?.map((tool) => tool.name)).toContain("describe_schema");
  });
});
