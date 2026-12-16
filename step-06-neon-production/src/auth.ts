import { betterAuth } from "better-auth";
import { env } from "cloudflare:workers";
import { createAuthOptions } from "./auth-options";
import { attachPersonalCompany } from "./orgs";

/**
 * Sign-in for Stockroom's notes server (step 4).
 *
 * The configuration itself lives in auth-options.ts; this file supplies what
 * only the Worker has: its bindings, its public URL and its secret.
 */

/**
 * The server's own public URL. It comes from BETTER_AUTH_URL, which `cf dev`
 * reads from `.dev.vars` and the deployed Worker reads from its secrets. The
 * fallback exists for the Better Auth CLI, which loads this file in Node where
 * the `cloudflare:workers` env is a stub that answers every property with a
 * function; a deployed Worker without the variable fails loudly at its first
 * sign-in rather than quietly issuing tokens for localhost.
 */
function baseUrl(): string {
  const url = env.BETTER_AUTH_URL;
  const resolved = typeof url === "string" && url.trim() ? url : "http://localhost:5173";
  return resolved.replace(/\/$/, "");
}

export function mcpResource(): string {
  return `${baseUrl()}/mcp`;
}

export const auth = betterAuth(
  createAuthOptions({
    database: env.AUTH_DB,
    baseUrl: baseUrl(),
    secret: env.BETTER_AUTH_SECRET,
    // Runs the moment a user is signed in: their company is attached to the new
    // session, so every signed-in person has one before they can call a tool.
    onSessionCreate: async ({ id, userId }) => {
      await attachPersonalCompany(userId, id);
    },
  }),
);
