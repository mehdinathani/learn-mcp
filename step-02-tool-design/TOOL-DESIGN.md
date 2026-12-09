# Tool design: a bad version next to the good one

The step 1 server had two working tools. Step 2 asks a different question: will
the model *choose* the right tool, and can the host tell what a tool will do
before it runs it?

`src/bad-example.ts` holds a deliberately bad version (never registered).
`src/index.ts` holds the four notes tools that ship.

## The bad tool

```ts
server.registerTool("notes", {
  title: "Notes",
  inputSchema: z.object({ data: z.any() }),
}, async () => ({ content: [{ type: "text", text: "ok" }] }));
```

| Problem | What goes wrong |
| --- | --- |
| Name `notes` | A noun, not an action. Some clients (claude.ai among them) load tools on demand by searching names and descriptions for the user's words. "notes" matches a search for "notes", not for "delete the delivery note". |
| No description | The model has nothing to match a request against, so it guesses between this and every other tool. |
| `data: z.any()` | Anything is accepted. A missing title, a 2 MB string and a wrong field all reach the handler, so the failure appears *after* the work starts, not in the call itself. |
| No `outputSchema` | The reply is prose only, so the client cannot render a list or check the result. |
| No annotations | The host cannot tell a read from a deletion, so it cannot ask for confirmation on the dangerous one. |
| `"ok"` as the reply | The model cannot tell success from silence, and cannot recover from either. |

## The good tools

| Decision | Why |
| --- | --- |
| Names are verbs with the user's words: `list_notes`, `get_note`, `create_note`, `delete_note` | Each name answers "what will happen", and each contains the word a user says: list, get/read, create/add, delete/remove. |
| The first sentence of each description says **when** to use it | The model decides from the first words it reads; "Use this when the user asks to write something down" beats a description of the implementation. |
| Tight schemas: required fields, length limits, `z.string().uuid()` for ids | Bad calls fail before they run, with a message naming the field and the limit. |
| The list returns titles, not full text | Keeps the reply inside the model's context, and gives a reason to call `get_note`. |
| Text plus `structuredContent` on every tool | The model reads the text; the client can render the structure. |
| `readOnlyHint` on the two read tools, `destructiveHint` on `delete_note` | The host can permit reads silently and ask before a deletion. |
| Errors say what to do next: `There is no note with id "…". Call list_notes…` | The model can recover on its own instead of retrying the same call. |
| Notes live in KV under `note:<id>` | Cloudflare may answer the next call from another copy of the Worker; memory would lose the note. |

## The test that actually checks it

`test/server.test.ts` covers behaviour the model depends on: create → read → list
→ delete, a recoverable "not found" error, 20 concurrent creates staying apart,
and the names, descriptions and annotations in `tools/list`. A tool description
is a prompt, so the closest thing to a unit test for it is the prompt set you try
by hand in Claude and ChatGPT (step 2, prompt 7).
