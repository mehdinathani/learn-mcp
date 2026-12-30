import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { auth } from "./auth";
import { listUserCompanies } from "./orgs";
import { findPendingInvitation } from "./members";
import { listSsoProviders } from "./sso";

/**
 * The two pages the OAuth flow needs.
 *
 * A client connecting to /mcp is sent to /sign-in when nobody is signed in, and
 * to /consent to approve the connection. Both URLs carry a signed copy of the
 * authorization request (`oauth_query`), which we pass back untouched: Better
 * Auth verifies the signature before continuing, so a page cannot be tricked
 * into sending the user somewhere else.
 *
 * They are plain HTML with a few lines of fetch, not a framework: the point of
 * this step is the flow, and a bundle would hide it.
 */

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function page(title: string, body: string, script: string, status = 200): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; }
  h1 { font-size: 1.25rem; }
  p.hint { opacity: .75; font-size: .9rem; }
  label { display: block; margin: .75rem 0 .25rem; font-size: .9rem; }
  input { width: 100%; padding: .6rem; font: inherit; border: 1px solid #8888; border-radius: .4rem; }
  button { margin-top: 1rem; padding: .6rem 1rem; font: inherit; border-radius: .4rem; border: 1px solid #8888; cursor: pointer; }
  button[value="deny"] { background: transparent; }
  .row { display: flex; gap: .5rem; }
  .row > * { flex: 1; }
  .error { color: #c00; min-height: 1.5em; font-size: .9rem; }
  ul.companies { list-style: none; padding: 0; }
  ul.companies li { margin: .5rem 0; }
  ul.companies button { width: 100%; text-align: left; margin-top: 0; }
</style>
</head>
<body>
${body}
<script>${script}</script>
</body>
</html>`,
    {
      status,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    },
  );
}

/** `/sign-in`: email and password, then the authorization request continues. */
export function signInPage(): Response {
  return page(
    "Sign in to Stockroom",
    `<h1>Sign in to Stockroom</h1>
<p class="hint">This is the account the connector uses. New here? Use the same form; the account is created if it does not exist.</p>
<form id="form">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="username" required>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" minlength="8" required>
  <div class="row">
    <button type="submit" value="signin">Sign in</button>
    <button type="button" id="signup">Create account</button>
  </div>
  <p class="error" id="error" role="alert"></p>
</form>
<p class="hint" style="margin-top:2rem">Or sign in with your company account:</p>
<form id="sso-form">
  <label for="sso-email">Work email</label>
  <input id="sso-email" name="email" type="email" autocomplete="username" required>
  <button type="submit">Continue with SSO</button>
  <p class="error" id="sso-error" role="alert"></p>
</form>`,
    `
const form = document.getElementById("form");
const error = document.getElementById("error");

// The whole query string is the signed authorization request. Better Auth
// checks its signature, so it is safe to pass back as-is.
async function submit(path, extra = {}) {
  error.textContent = "";
  const body = {
    email: form.email.value,
    password: form.password.value,
    oauth_query: location.search.slice(1),
    ...extra,
  };
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    error.textContent = data.message || "That did not work. Check your email and password.";
    return;
  }
  if (data.url) { location.href = data.url; return; }
  // No authorization request to continue (a plain sign-in): show the consent
  // step or a short confirmation instead of looping.
  error.textContent = "Signed in. You can close this tab and connect again.";
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  void submit("/api/auth/sign-in/email");
});
document.getElementById("signup").addEventListener("click", () => {
  if (form.password.value.length < 8) {
    error.textContent = "A password needs at least 8 characters.";
    return;
  }
  // sign-up/email requires a name (sign-in does not take one). The email's
  // local part is a sensible default; nothing in this step shows it as a name.
  void submit("/api/auth/sign-up/email", { name: form.email.value.split("@")[0] });
});

// Company SSO: the email domain finds the provider the company's admin linked.
// The callbackURL is only used when there is no connector authorization
// request to continue; with one, the signed oauth_query resumes that flow.
const ssoForm = document.getElementById("sso-form");
const ssoError = document.getElementById("sso-error");
ssoForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  ssoError.textContent = "";
  const response = await fetch("/api/auth/sign-in/sso", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({
      email: ssoForm.email.value,
      callbackURL: "/select-company",
      oauth_query: location.search.slice(1),
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    ssoError.textContent = data.message || "No company identity provider matches that email address.";
    return;
  }
  if (data.url) { location.href = data.url; return; }
  ssoError.textContent = "Could not start single sign-on. Start again from your client.";
});
`,
  );
}

type ConsentView = {
  clientName: string;
  clientHost: string;
  redirectHost: string;
  scopes: string[];
};

/**
 * `/consent`: shows who is asking and where the answer goes, then accepts or
 * denies. The signed query is verified on the server first, so a tampered page
 * URL fails here instead of at the client.
 */
export async function consentPage(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const oauthQuery = new URLSearchParams(
    [...params].filter(([key, value]) => key === "sig" || key === "ba_param" || params.getAll("ba_param").includes(key)),
  ).toString();

  // `secretConfig` may also be a rotating-key object; the verifier takes the
  // plain secret string, which is what Better Auth signs the query with here.
  const { secret } = await auth.$context;
  const valid = oauthQuery.length > 0 && (await verifyOAuthQueryParams(oauthQuery, secret));
  if (!valid) {
    return page(
      "That link has expired",
      `<h1>That link has expired</h1>
<p>The connection request was changed or took too long. Start again from your client.</p>`,
      "",
    );
  }

  const verified = new URLSearchParams(oauthQuery);
  const clientId = verified.get("client_id") ?? "";
  const requestedScopes = (verified.get("scope") ?? "openid profile").split(" ").filter(Boolean);

  let view: ConsentView = {
    clientName: "An MCP client",
    clientHost: clientId.startsWith("https://") ? new URL(clientId).host : clientId,
    redirectHost: "",
    scopes: requestedScopes,
  };

  try {
    const client = await auth.api.getOAuthClientPublic({
      query: { client_id: clientId },
      headers: request.headers,
    });
    const redirect = Array.isArray(client.redirect_uris) ? client.redirect_uris[0] : undefined;
    let redirectHost = "";
    if (typeof redirect === "string") {
      redirectHost = redirect.includes("://") ? new URL(redirect).host : new URL(redirect).pathname;
    }
    view = {
      clientName: client.client_name ?? view.clientName,
      // The host of a CIMD client_id is the one thing the user can check; a
      // dynamically registered client falls back to the homepage it declared.
      clientHost: view.clientHost || (client.client_uri ?? ""),
      redirectHost,
      scopes: requestedScopes,
    };
  } catch {
    // A client we cannot load still gets a page; the consent endpoint will
    // refuse it, which is the right place for that decision.
  }

  return page(
    "Connect to Stockroom",
    `<h1>Connect to Stockroom</h1>
<p><strong>${escapeHtml(view.clientName)}</strong>${view.clientHost ? ` (${escapeHtml(view.clientHost)})` : ""} wants to use your Stockroom notes.</p>
<p class="hint">It will be able to: ${view.scopes.map((scope) => escapeHtml(scope)).join(", ")}.</p>
${view.redirectHost ? `<p class="hint">Your answer goes to ${escapeHtml(view.redirectHost)}.</p>` : ""}
<div class="row">
  <button id="accept" type="button">Allow</button>
  <button id="deny" type="button" value="deny">Deny</button>
</div>
<p class="error" id="error" role="alert"></p>`,
    `
const error = document.getElementById("error");
async function decide(accept) {
  const response = await fetch("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ accept, oauth_query: location.search.slice(1) }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    error.textContent = data.message || "That did not work. Start again from your client.";
    return;
  }
  if (data.url) location.href = data.url;
  else error.textContent = "Answered. You can close this tab.";
}
document.getElementById("accept").addEventListener("click", () => void decide(true));
document.getElementById("deny").addEventListener("click", () => void decide(false));
`,
  );
}

async function getSignedInSession(request: Request) {
  try {
    return await auth.api.getSession({ headers: request.headers });
  } catch {
    return null;
  }
}

/**
 * `/select-company`: shown after sign-in when the user belongs to more than
 * one company (or their session's active company is stale). The chosen company
 * becomes the session's active one and the authorization request continues, so
 * the access token carries the company the user picked.
 */
export async function selectCompanyPage(request: Request): Promise<Response> {
  const signedIn = await getSignedInSession(request);
  if (!signedIn) {
    return page(
      "Sign in first",
      `<h1>Your session has expired</h1>
<p>Start again from your MCP client so you can sign in and choose a company.</p>`,
      "",
      401,
    );
  }

  const companies = await listUserCompanies(signedIn.user.id);
  if (companies.length === 0) {
    return page(
      "No companies yet",
      `<h1>No companies yet</h1>
<p>This account does not belong to a company. Start again from your MCP client.</p>`,
      "",
      403,
    );
  }

  const activeOrgId = signedIn.session.activeOrganizationId;
  const items = companies
    .map((company) => {
      const current = company.orgId === activeOrgId;
      return `<li><button type="button" class="company" data-org-id="${escapeHtml(company.orgId)}">${escapeHtml(company.name)}${current ? " (current)" : ""} — ${escapeHtml(company.role)}</button></li>`;
    })
    .join("\n");

  return page(
    "Choose a company",
    `<h1>Choose a company</h1>
<p class="hint">Signed in as ${escapeHtml(signedIn.user.email)}. Pick the company this connection should work in.</p>
<ul class="companies">
${items}
</ul>
<p class="error" id="error" role="alert"></p>`,
    `
const error = document.getElementById("error");
const buttons = Array.from(document.querySelectorAll("button.company"));
for (const button of buttons) {
  button.addEventListener("click", async () => {
    error.textContent = "";
    for (const other of buttons) other.disabled = true;
    try {
      const active = await fetch("/api/auth/organization/set-active", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ organizationId: button.dataset.orgId }),
      });
      const activeData = await active.json().catch(() => ({}));
      if (!active.ok) throw new Error(activeData.message || "Could not select that company.");
      const next = await fetch("/api/auth/oauth2/continue", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ postLogin: true, oauth_query: location.search.slice(1) }),
      });
      const nextData = await next.json().catch(() => ({}));
      if (!next.ok) throw new Error(nextData.message || "Could not continue the connection.");
      if (nextData.url) { location.href = nextData.url; return; }
      error.textContent = "Could not continue. Start again from your client.";
    } catch (failure) {
      error.textContent = failure instanceof Error ? failure.message : "That did not work.";
    }
    for (const other of buttons) other.disabled = false;
  });
}
`,
  );
}

/**
 * `/accept-invitation?id=...`: the signed-in page where an invitee accepts.
 *
 * The server sends no email, so the admin shares this link. A visitor who is
 * not signed in gets a sign-in form first; after signing in, only an account
 * whose email matches the invitation can accept it. The actual acceptance calls
 * Better Auth's organization endpoint with the browser's session cookie.
 */
export async function acceptInvitationPage(request: Request): Promise<Response> {
  const invitationId = new URL(request.url).searchParams.get("id")?.trim() ?? "";
  if (!invitationId) {
    return page(
      "Invitation link not valid",
      `<h1>This invitation link is not valid</h1>
<p>Ask the admin who invited you for the full accept link.</p>`,
      "",
      400,
    );
  }

  const signedIn = await getSignedInSession(request);
  if (!signedIn) {
    return page(
      "Accept an invitation",
      `<h1>Accept an invitation</h1>
<p class="hint">Sign in or create an account with the email address that was invited. You will see the invitation next.</p>
<form id="form">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="username" required>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" minlength="8" required>
  <div class="row">
    <button type="submit">Sign in</button>
    <button type="button" id="signup">Create account</button>
  </div>
  <p class="error" id="error" role="alert"></p>
</form>`,
      `
const form = document.getElementById("form");
const error = document.getElementById("error");
async function submit(path, body) {
  error.textContent = "";
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    error.textContent = data.message || "That did not work. Check your email and password.";
    return;
  }
  location.reload();
}
form.addEventListener("submit", (event) => {
  event.preventDefault();
  void submit("/api/auth/sign-in/email", {
    email: form.email.value,
    password: form.password.value,
  });
});
document.getElementById("signup").addEventListener("click", () => {
  if (form.password.value.length < 8) {
    error.textContent = "A password needs at least 8 characters.";
    return;
  }
  void submit("/api/auth/sign-up/email", {
    email: form.email.value,
    password: form.password.value,
    name: form.email.value.split("@")[0],
  });
});
`,
    );
  }

  const invitation = await findPendingInvitation(invitationId);
  if (!invitation) {
    return page(
      "Invitation not available",
      `<h1>This invitation is not available</h1>
<p>It may have expired, been used already, or been cancelled. Ask the admin who invited you to send a new one.</p>`,
      "",
      404,
    );
  }

  const accountEmail = signedIn.user.email.toLowerCase();
  if (accountEmail !== invitation.email.toLowerCase()) {
    return page(
      "Wrong account",
      `<h1>This invitation is for a different email address</h1>
<p>You are signed in as ${escapeHtml(signedIn.user.email)}. Sign in with the account that was invited, then open this link again.</p>
<button id="signout" type="button">Sign out</button>
<p class="error" id="error" role="alert"></p>`,
      `
const error = document.getElementById("error");
document.getElementById("signout").addEventListener("click", async () => {
  const response = await fetch("/api/auth/sign-out", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: "{}",
  });
  if (!response.ok) {
    error.textContent = "Could not sign out. Close the tab and start again.";
    return;
  }
  location.reload();
});
`,
      403,
    );
  }

  const expires = invitation.expiresAt.toISOString().slice(0, 10);
  return page(
    "Join " + invitation.organizationName,
    `<h1>Join ${escapeHtml(invitation.organizationName)}</h1>
<p><strong>${escapeHtml(invitation.email)}</strong> was invited to join <strong>${escapeHtml(invitation.organizationName)}</strong> as ${escapeHtml(invitation.role)}.</p>
<p class="hint">This invitation expires on ${escapeHtml(expires)}.</p>
<div class="row">
  <button id="accept" type="button">Accept</button>
  <button id="deny" type="button" value="deny">Decline</button>
</div>
<p class="error" id="error" role="alert"></p>`,
    `
const error = document.getElementById("error");
const invitationId = ${JSON.stringify(invitationId)};
async function decide(accept) {
  error.textContent = "";
  const response = await fetch(
    accept ? "/api/auth/organization/accept-invitation" : "/api/auth/organization/reject-invitation",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ invitationId }),
    },
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    error.textContent = data.message || "That did not work. Start again from the invitation link.";
    return;
  }
  document.body.innerHTML = accept
    ? "<h1>You joined the company</h1><p>Reconnect your MCP client and choose this company when asked.</p>"
    : "<h1>Invitation declined</h1><p>You can close this tab.</p>";
}
document.getElementById("accept").addEventListener("click", () => void decide(true));
document.getElementById("deny").addEventListener("click", () => void decide(false));
`,
  );
}

/**
 * `/company-sso`: the signed-in admin page where a company links its own OIDC
 * identity provider (step 7, instruction 6).
 *
 * The form posts to Better Auth's `/api/auth/sso/register` with the browser
 * session. Better Auth checks that the signed-in user is an admin of the
 * company, and the page only shows the form when the session's active company
 * is one they administer. The client secret is typed into the form and posted
 * straight to the server; it is never put in a tool call or a URL.
 */
export async function companySsoPage(request: Request): Promise<Response> {
  const signedIn = await getSignedInSession(request);
  if (!signedIn) {
    return page(
      "Set up single sign-on",
      `<h1>Set up single sign-on</h1>
<p class="hint">Sign in with an admin account to link your company's identity provider.</p>
<form id="form">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="username" required>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" minlength="8" required>
  <div class="row">
    <button type="submit">Sign in</button>
    <button type="button" id="signup">Create account</button>
  </div>
  <p class="error" id="error" role="alert"></p>
</form>`,
      `
const form = document.getElementById("form");
const error = document.getElementById("error");
async function submit(path, body) {
  error.textContent = "";
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    error.textContent = data.message || "That did not work. Check your email and password.";
    return;
  }
  location.reload();
}
form.addEventListener("submit", (event) => {
  event.preventDefault();
  void submit("/api/auth/sign-in/email", {
    email: form.email.value,
    password: form.password.value,
  });
});
document.getElementById("signup").addEventListener("click", () => {
  if (form.password.value.length < 8) {
    error.textContent = "A password needs at least 8 characters.";
    return;
  }
  void submit("/api/auth/sign-up/email", {
    email: form.email.value,
    password: form.password.value,
    name: form.email.value.split("@")[0],
  });
});
`,
    );
  }

  const activeOrgId = signedIn.session.activeOrganizationId;
  const companies = await listUserCompanies(signedIn.user.id);
  const active = companies.find((company) => company.orgId === activeOrgId);
  if (!active || active.role !== "admin") {
    return page(
      "Only an admin can set up single sign-on",
      `<h1>Only an admin can set up single sign-on</h1>
<p>You are signed in as ${escapeHtml(signedIn.user.email)}${active ? ` in ${escapeHtml(active.name)} as ${escapeHtml(active.role)}` : ""}. Ask an admin of this company to link the identity provider, or open this page after choosing a company where you are an admin.</p>`,
      "",
      403,
    );
  }

  const providers = await listSsoProviders(active.orgId);
  const list =
    providers.length === 0
      ? `<p class="hint">No identity provider is linked to ${escapeHtml(active.name)} yet.</p>`
      : `<ul class="providers">${providers
          .map(
            (provider) =>
              `<li><strong>${escapeHtml(provider.providerId)}</strong> — ${escapeHtml(provider.domain)} (issuer ${escapeHtml(provider.issuer)})</li>`,
          )
          .join("")}</ul>`;

  const callbackBase = `${new URL(request.url).origin}/api/auth/sso/callback/`;

  return page(
    `Single sign-on for ${active.name}`,
    `<h1>Single sign-on for ${escapeHtml(active.name)}</h1>
<p class="hint">Signed in as ${escapeHtml(signedIn.user.email)} (admin). Link your company's OIDC identity provider so staff can sign in with their company account and join ${escapeHtml(active.name)} as members.</p>
${list}
<form id="sso-form">
  <label for="providerId">Provider ID (for example acme-okta)</label>
  <input id="providerId" name="providerId" pattern="[a-z0-9][a-z0-9-]{1,30}" required>
  <label for="issuer">Issuer URL</label>
  <input id="issuer" name="issuer" type="url" placeholder="https://acme.okta.com" required>
  <label for="domain">Email domain</label>
  <input id="domain" name="domain" placeholder="acme.com" required>
  <label for="clientId">Client ID</label>
  <input id="clientId" name="clientId" required>
  <label for="clientSecret">Client secret</label>
  <input id="clientSecret" name="clientSecret" type="password" autocomplete="off" required>
  <p class="hint">Give your identity provider this redirect URI: <code>${escapeHtml(callbackBase)}&lt;provider ID&gt;</code></p>
  <button type="submit">Link identity provider</button>
  <p class="error" id="error" role="alert"></p>
  <p class="hint" id="done"></p>
</form>`,
    `
const form = document.getElementById("sso-form");
const error = document.getElementById("error");
const done = document.getElementById("done");
const organizationId = ${JSON.stringify(active.orgId)};
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  error.textContent = "";
  done.textContent = "";
  const response = await fetch("/api/auth/sso/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({
      providerId: form.providerId.value.trim(),
      issuer: form.issuer.value.trim(),
      domain: form.domain.value.trim(),
      organizationId,
      oidcConfig: {
        clientId: form.clientId.value.trim(),
        clientSecret: form.clientSecret.value,
      },
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    error.textContent = data.message || "Could not link that provider. Check the issuer and client details.";
    return;
  }
  form.clientSecret.value = "";
  done.textContent =
    "Linked " + data.providerId + ". Staff can now sign in with a @" + form.domain.value.trim() +
    " email. Give your identity provider this redirect URI: " + data.redirectURI;
});
`,
  );
}
