import type { BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "./cimd-fetch";

/**
 * The auth configuration, built from plain values so it can be created twice:
 * once by the Worker in auth.ts, and once by the schema-generation script in
 * scripts/generate-auth-schema.ts, which runs in Node and has no Worker `env`.
 * Keeping the plugins here means the generated schema can never describe a
 * different plugin set than the running server.
 */

// Roles are ours, not Better Auth's defaults: this step teaches exactly two,
// and the admin one owns the company-wide tool.
const statement = {
  note: ["read", "write"],
  member: ["list"],
} as const;

const ac = createAccessControl(statement);

const admin = ac.newRole({
  note: ["read", "write"],
  member: ["list"],
});

const member = ac.newRole({
  note: ["read", "write"],
});

export type AuthOptionsInput = {
  database: BetterAuthOptions["database"];
  /** The server's own public URL, without a trailing slash. */
  baseUrl: string;
  secret: string;
  /**
   * Runs after a session is stored. The Worker passes a function that gives the
   * new user their company; the schema script passes nothing, because there is
   * no database to write to.
   */
  onSessionCreate?: (session: { id: string; userId: string }) => Promise<void>;
};

export function createAuthOptions({ database, baseUrl, secret, onSessionCreate }: AuthOptionsInput) {
  return {
    baseURL: baseUrl,
    secret,
    database,
    emailAndPassword: {
      enabled: true,
      // This is a bootcamp server with no email provider: anyone who signs up
      // can use it, and each new user gets their own company on first sign-in.
      requireEmailVerification: false,
    },
    // The OAuth provider looks sessions up in the database, so the session must
    // be stored there.
    session: { storeSessionInDatabase: true },
    // The JWT plugin's /token route would hand out session JWTs signed with the
    // same key as access tokens; this server issues tokens through /oauth2/token.
    disabledPaths: ["/token"],
    databaseHooks: onSessionCreate
      ? {
          session: {
            create: {
              after: async (session) => {
                await onSessionCreate({ id: session.id, userId: session.userId });
              },
            },
          },
        }
      : undefined,
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          // The company travels in the token as `org`, so a tool can never be
          // told which company to act for: it reads the one the user signed in
          // with, and index.ts re-checks it against the database per request.
          definePayload: async ({ user, session }) => ({
            org: session.activeOrganizationId ?? null,
            email: user.email,
          }),
        },
      }),
      organization({
        ac,
        roles: { admin, member },
        // Whoever creates a company is its admin. Without this Better Auth would
        // assign `owner`, a role this server does not define.
        creatorRole: "admin",
      }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        // The protected resource identifier tokens are bound to: the public
        // /mcp URL, so a token cannot be replayed against another server.
        resource: `${baseUrl}/mcp`,
        // The provider records consent per "reference", and that reference is
        // what `customAccessTokenClaims` below receives. We use the company the
        // session is acting for, so the company travels from sign-in to token
        // without a tool ever being able to choose one.
        postLogin: {
          // Each user has one company here, so there is no account to pick.
          // `shouldRedirect` never asks for one; `page` is required by the type
          // and is never reached.
          page: "/sign-in",
          shouldRedirect: () => false,
          consentReferenceId: ({ session }) => {
            const orgId = session?.activeOrganizationId;
            return typeof orgId === "string" && orgId ? orgId : undefined;
          },
        },
        // This is what a real MCP client's access token carries. The JWT
        // plugin's `definePayload` above only shapes its own test-only token,
        // so without this the OAuth token has no `org` claim and /mcp cannot
        // tell which company to act for (resolveTenant would refuse it).
        customAccessTokenClaims: ({ referenceId }) => ({
          ...(referenceId ? { org: referenceId } : {}),
        }),
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  } satisfies BetterAuthOptions;
}
