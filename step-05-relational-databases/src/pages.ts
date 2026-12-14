import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { auth } from "./auth";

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

function page(title: string, body: string, script: string): Response {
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
</style>
</head>
<body>
${body}
<script>${script}</script>
</body>
</html>`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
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
