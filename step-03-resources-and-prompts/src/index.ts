import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * Stockroom's notes server (step 3).
 *
 * Step 2 taught the tools. This step adds the other two primitives: every note
 * is also a resource at note://{id} (data the client or user attaches), and one
 * prompt (summarize_notes) is a message template the user picks from a menu.
 *
 * Same shape as step 1: the handler is created once at module level, and
 * createServer() builds a fresh McpServer for every request. The notes
 * themselves live in Workers KV (binding NOTES), because a later request may be
 * answered by a different copy of this Worker on another machine.
 *
 * The tools here are written to be *chosen* correctly, not just to work: the
 * name and the first sentence of each description use the words a user says,
 * the input schema rejects bad calls before they run, and every result comes
 * back as text (for the model to read) plus structured content (for the client
 * to render).
 */

const SERVER_NAME = "learn-mcp-step-03";

const NOTE_PREFIX = "note:";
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

function noteKey(id: string) {
  return `${NOTE_PREFIX}${id}`;
}

async function readNote(id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(noteKey(id), "json");
}

/**
 * Every note, newest first, cut to `limit`. Tools and resources both need this,
 * so it lives in one place: a list that disagreed with the resources would make
 * the model and the client see different notes.
 */
async function loadNotes(limit = MAX_LIST_LIMIT): Promise<Note[]> {
  // KV lists keys in lexicographic order and caps one page at 1,000 keys. At
  // notes size we can read the page and sort by time; a real table with many
  // rows moves to Postgres in step 5.
  const listed = await env.NOTES.list({ prefix: NOTE_PREFIX, limit: MAX_LIST_LIMIT });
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

function createServer() {
  const server = new McpServer({
    name: SERVER_NAME,
    version: "1.0.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the notes saved for Stockroom, newest first, with each note's id and title. Use this when the user asks what notes there are, asks to see their notes, or needs the id of a note before reading or deleting it. Returns titles only: call get_note for a note's full text.",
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
      const newest = (await loadNotes(limit ?? 20)).map(({ id, title, updatedAt }) => ({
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
      const note = await readNote(id);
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
        "Save a new note for Stockroom with a title and its text. Use this whenever the user asks to write something down, take a note, save a thought, remember something or add a reminder. Returns the new note's id.",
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

      // JSON with an explicit expiry-free write: notes stay until deleted.
      await env.NOTES.put(noteKey(note.id), JSON.stringify(note));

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
      const note = await readNote(id);
      if (!note) return notFound(id);

      await env.NOTES.delete(noteKey(id));
      handler.notify.resourcesChanged();

      return {
        content: [{ type: "text", text: `Deleted the note "${note.title}".` }],
        structuredContent: { deletedId: id, title: note.title },
      };
    },
  );

  // --- Resources -----------------------------------------------------------
  // A resource is data at an address, chosen by the host app or the user, not
  // by the model: attaching a note to a chat is a resource read, while asking
  // the server for one is a tool call. Both exist here on purpose, because the
  // two have different owners.
  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const notes = await loadNotes();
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
      const note = await readNote(id);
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
        "Summarize the notes saved for Stockroom, newest first, optionally only those that mention a tag.",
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

const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
