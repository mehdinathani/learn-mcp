import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { auth, mcpResource } from "./auth";
import { consentPage, signInPage } from "./pages";
import { listCompanyMembers, resolveTenant, type Tenant } from "./orgs";

/**
 * Stockroom's notes server, now signed in (step 4).
 *
 * The notes are the same primitives as step 3. What is new is who may touch
 * them: every request to /mcp must carry an access token, that token names the
 * company the user signed in with, and every KV key is scoped to that company
 * and user. A tool can never be told which company or user to act for, because
 * no tool takes one as an argument.
 *
 * Two boundaries keep that honest:
 * - `requireMcpAuth` verifies the token (signature, issuer, audience, expiry)
 *   before any MCP code runs, and hands us the verified claims.
 * - `resolveTenant` re-reads the membership from D1 on every request, so a
 *   person removed or demoted loses the right on their next call, not at their
 *   next sign-in.
 */

const SERVER_NAME = "learn-mcp-step-04";

const MAX_TITLE_LENGTH = 100;
const MAX_TEXT_LENGTH = 10_000;
const MAX_LIST_LIMIT = 50;

type Note = {
  id: string;
  title: string;
  text: string;
  createdAt: string;
  updatedAt: string;
};

/** The shape every note is stored and returned in. */
const noteOutput = z.object({
  id: z.string().describe("The note's id, the handle you use to read or delete it."),
  title: z.string(),
  text: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** A note as a list shows it: enough to choose one, without every note's body. */
const noteSummaryOutput = z.object({
  id: z.string(),
  title: z.string(),
  updatedAt: z.string(),
});

/**
 * A tool error the model can act on. `isError` tells the client the call did
 * not do what was asked, and the text says what to try next, so the model can
 * recover instead of repeating the same call.
 */
function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

/**
 * KV keys start with the company and the user, so listing by prefix can only
 * ever return that person's notes. The tenant comes from the verified token,
 * never from a tool argument.
 */
function notePrefix(tenant: Tenant) {
  return `org:${tenant.orgId}:user:${tenant.userId}:note:`;
}

function noteKey(tenant: Tenant, id: string) {
  return `${notePrefix(tenant)}${id}`;
}

async function readNote(tenant: Tenant, id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(noteKey(tenant, id), "json");
}

/**
 * Every note this user can see, newest first, cut to `limit`. Tools and
 * resources both need this, so it lives in one place: a list that disagreed
 * with the resources would make the model and the client see different notes.
 */
async function loadNotes(tenant: Tenant, limit = MAX_LIST_LIMIT): Promise<Note[]> {
  // KV lists keys in lexicographic order and caps one page at 1,000 keys. At
  // notes size we can read the page and sort by time; a real table with many
  // rows moves to Postgres in step 5.
  const listed = await env.NOTES.list({ prefix: notePrefix(tenant), limit: MAX_LIST_LIMIT });
  const notes: Note[] = [];

  for (const key of listed.keys) {
    const note = await env.NOTES.get<Note>(key.name, "json");
    if (note) notes.push(note);
  }

  return notes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}

/** How a note reads when a client attaches it as a resource. */
function noteAsText(note: Note) {
  return `# ${note.title}\n\n${note.text}\n\nLast updated ${note.updatedAt} (id ${note.id}).`;
}

function notFound(id: string) {
  return toolError(
    `There is no note with id "${id}". Call list_notes to see the ids you can read, then use one of those.`,
  );
}

function createServer(tenant: Tenant) {
  const server = new McpServer({
    name: SERVER_NAME,
    version: "1.0.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List this user's notes, newest first, with each note's id and title. Use this when the user asks what notes there are, asks to see their notes, or needs the id of a note before reading or deleting it. Returns titles only: call get_note for a note's full text.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIST_LIMIT)
          .optional()
          .describe(`How many notes to return, from 1 to ${MAX_LIST_LIMIT}. Defaults to 20.`),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummaryOutput),
        count: z.number().int().describe("How many notes this reply contains."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit }) => {
      const newest = (await loadNotes(tenant, limit ?? 20)).map(({ id, title, updatedAt }) => ({
        id,
        title,
        updatedAt,
      }));

      // The ids go in the text as well as in structuredContent: some clients
      // show the model only the text, so a list without ids leaves it unable to
      // call get_note or delete_note afterwards.
      const summary =
        newest.length === 0
          ? "There are no notes yet. Use create_note to add the first one."
          : newest.length === 1
            ? `There is 1 note, newest first:\n- "${newest[0]!.title}" (id ${newest[0]!.id})`
            : `There are ${newest.length} notes, newest first:\n${newest
                .map((note) => `- "${note.title}" (id ${note.id})`)
                .join("\n")}`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: { notes: newest, count: newest.length },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get one note",
      description:
        "Read one note in full by its id, including its text. Use this when the user asks to open, read or show a specific note, or asks what a note says. Get the id from list_notes first.",
      inputSchema: z.object({
        id: z.string().uuid().describe("The note's id, exactly as list_notes or create_note returned it."),
      }),
      outputSchema: noteOutput,
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const note = await readNote(tenant, id);
      if (!note) return notFound(id);

      return {
        content: [{ type: "text", text: `Note "${note.title}":\n\n${note.text}` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new note with a title and its text. Use this whenever the user asks to write something down, take a note, save a thought, remember something or add a reminder. Returns the new note's id.",
      inputSchema: z.object({
        title: z
          .string()
          .min(1)
          .max(MAX_TITLE_LENGTH)
          .describe(`A short title for the note, up to ${MAX_TITLE_LENGTH} characters. Not the note's text.`),
        text: z
          .string()
          .min(1)
          .max(MAX_TEXT_LENGTH)
          .describe(`The note's full text, up to ${MAX_TEXT_LENGTH} characters.`),
      }),
      outputSchema: noteOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ title, text }) => {
      const now = new Date().toISOString();
      const note: Note = {
        id: crypto.randomUUID(),
        title,
        text,
        createdAt: now,
        updatedAt: now,
      };

      await env.NOTES.put(noteKey(tenant, note.id), JSON.stringify(note));

      // Tell any client holding an open subscriptions/listen stream that the
      // resource list changed. This reaches only streams open on *this*
      // handler instance, which is enough here: the list is also rebuilt on
      // every resources/list, so a client that misses it is still correct.
      handler.notify.resourcesChanged();

      return {
        content: [{ type: "text", text: `Saved note "${note.title}" with id ${note.id}.` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its id. Use this only when the user asks to delete, remove or throw away a specific note. This cannot be undone, so confirm which note first by listing or reading it.",
      inputSchema: z.object({
        id: z.string().uuid().describe("The id of the note to delete, from list_notes."),
      }),
      outputSchema: z.object({
        deletedId: z.string(),
        title: z.string().describe("The title of the note that was deleted."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ id }) => {
      const note = await readNote(tenant, id);
      if (!note) return notFound(id);

      await env.NOTES.delete(noteKey(tenant, id));
      handler.notify.resourcesChanged();

      return {
        content: [{ type: "text", text: `Deleted the note "${note.title}".` }],
        structuredContent: { deletedId: id, title: note.title },
      };
    },
  );

  // --- Admin-only tool ------------------------------------------------------
  // The company comes from the token, so a member cannot ask about another one.
  // A refusal here is an ordinary answer (the model can explain it), not a
  // challenge: re-authorizing would not change the person's role.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List everyone in the signed-in user's company with their email and role. Use this when an admin asks who is in their company or who has which role. Only admins may call it; members get a clear refusal.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({ userId: z.string(), email: z.string(), role: z.string() }),
        ),
        count: z.number().int(),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      if (tenant.role !== "admin") {
        return toolError(
          "Only an admin of this company can list its members. Ask an admin to make you one, or use your own notes.",
        );
      }

      const members = await listCompanyMembers(tenant.orgId);
      return {
        content: [
          {
            type: "text",
            text:
              members.length === 0
                ? "This company has no members yet."
                : `This company has ${members.length} member${members.length === 1 ? "" : "s"}:\n${members
                    .map((m) => `- ${m.email} (${m.role})`)
                    .join("\n")}`,
          },
        ],
        structuredContent: { members, count: members.length },
      };
    },
  );

  // --- Resources -----------------------------------------------------------
  // A resource is data at an address, chosen by the host app or the user, not
  // by the model: attaching a note to a chat is a resource read, while asking
  // the server for one is a tool call. Both exist here on purpose, because the
  // two have different owners. The listing is scoped to the caller's notes.
  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const notes = await loadNotes(tenant);
      return {
        resources: notes.map((note) => ({
          uri: `note://${note.id}`,
          name: note.title,
          description: `A Stockroom note, last updated ${note.updatedAt}.`,
          mimeType: "text/plain",
        })),
      };
    },
  });

  server.registerResource(
    "note",
    noteTemplate,
    {
      title: "Stockroom note",
      description: "One saved note as plain text, ready to attach to a conversation.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const id = String(variables.id);
      const note = await readNote(tenant, id);
      if (!note) {
        // resources/read has no `isError` flag: an unreadable URI is a protocol
        // error the client can show as "this resource is gone", which is true.
        throw new ResourceNotFoundError(uri.href, `There is no note with id "${id}".`);
      }

      return {
        contents: [{ uri: uri.href, text: noteAsText(note), mimeType: "text/plain" }],
      };
    },
  );

  // --- Prompts -------------------------------------------------------------
  // A prompt is a message template a *person* picks from the client's menu, so
  // the wording lives here and is reused instead of retyped. It is also the
  // primitive clients support least; step 10's skills over MCP are the modern
  // answer for reusable procedures.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Stockroom notes",
      description:
        "Summarize this user's notes, newest first, optionally only those that mention a tag.",
      argsSchema: z.object({
        tag: z
          .string()
          .min(1)
          .max(50)
          .optional()
          .describe("Only cover notes whose title or text mentions this word, such as a supplier."),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Summarize Stockroom's notes for me.",
              tag
                ? `Only include notes whose title or text mentions "${tag}".`
                : "Cover every note that is currently saved.",
              "Call list_notes to get the notes and their ids, then get_note for the text of each one you include.",
              "You can also read a note from its note://<id> resource if the client has attached it.",
              "Group what is urgent from what can wait, and end with one next action.",
            ].join(" "),
          },
        },
      ],
    }),
  );

  return server;
}

/**
 * One handler for the whole Worker. The factory runs once per request and gets
 * that request's `authInfo`, where the route below stashed the tenant resolved
 * from the verified token: no module-level state, so two signed-in people
 * served by the same Worker copy can never see each other's notes.
 */
const handler = createMcpHandler(
  (context) => {
    const tenant = context?.authInfo?.extra as Tenant | undefined;
    if (!tenant) {
      // Unreachable through the route (requireMcpAuth runs first), and a plain
      // error is right if it ever happens: there is no safe default tenant.
      throw new Error("No tenant on this request.");
    }
    return createServer(tenant);
  },
  // Only the 2026-07-28 protocol: the server does not keep protocol sessions,
  // so it rejects the older session-oriented traffic instead of half-serving it.
  { legacy: "reject" },
);

const authorizeMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const userId = typeof claims.sub === "string" ? claims.sub : "";
    const orgId = typeof claims.org === "string" ? claims.org : null;

    const tenant = await resolveTenant(userId, orgId);
    if (!tenant) {
      // The token is valid but the membership is gone (removed, or demoted out
      // of the company): a plain 403, never a scope challenge, because granting
      // a scope would not restore the right.
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32003, message: "You are not a member of this company any more." },
          id: null,
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    }

    return handler.fetch(request, {
      authInfo: {
        token: request.headers.get("authorization") ?? "",
        clientId: typeof claims.azp === "string" ? claims.azp : "",
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        // The tenant travels with the request, not in a module variable.
        extra: tenant,
      },
    });
  },
  { resource: mcpResource() },
);

export default {
  // The bindings arrive as `env`, but the module-level `env` from
  // `cloudflare:workers` is what the auth code reads, so the parameters are
  // only here to match `ExportedHandler` (the tests call fetch with all three).
  async fetch(request: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Better Auth serves sign-up, sign-in, the OAuth endpoints and the
    // discovery documents. Forwarding /.well-known/* is what lets a client find
    // the authorization server from the resource's own metadata.
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    if (url.pathname === "/sign-in") return signInPage();
    if (url.pathname === "/consent") return consentPage(request);

    if (url.pathname === "/mcp") {
      // 2026-07-28 is request/response only: POST is the whole transport.
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
      }
      return authorizeMcp(request);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
