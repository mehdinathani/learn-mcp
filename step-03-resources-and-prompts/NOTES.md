# Step 03 — Notes

**Live server:** https://learn-mcp-step-03.mehdi-stockroom.workers.dev/mcp

**Status:** built and deployed; resources and a prompt verified live and captured from the MCP Inspector (`claude.png`, `inspector-prompt.png`); ChatGPT checked and captured (`chatgpt.png`); reflection written; ready to commit + tag `step-03-done`.

## What I built

The step 2 notes server, plus the two MCP primitives it did not have yet.

- **Worker:** `learn-mcp-step-03`, `compatibility_date` `2026-12-09`, its own KV namespace `learn-mcp-step-03-notes` (id `d47c780db90f455b99d4898f3654e074`), deployed at `https://learn-mcp-step-03.mehdi-stockroom.workers.dev`.
- **Resources:** every note is also at `note://{id}`, registered with `ResourceTemplate` so `resources/templates/list` advertises the pattern and `resources/list` returns each saved note with its title and time. `resources/read` returns the note as text (title heading, text, last updated, id). A missing note throws `ResourceNotFoundError`, because `resources/read` has no `isError` flag: a gone URI is a protocol error, not empty text.
- **Notification:** `create_note` and `delete_note` call `handler.notify.resourcesChanged()`, which publishes `notifications/resources/list_changed` to every open `subscriptions/listen` stream on that handler instance.
- **Prompt:** `summarize_notes`, with an optional `tag` argument. Its message tells the model to call `list_notes` and `get_note`, mentions the `note://<id>` resource, and asks for urgent-versus-wait plus one next action.
- **Shared helper:** `loadNotes()` builds the list for both `list_notes` and the resource listing, so the model and the client can never see different notes.
- **Tests:** 7 in the Workers runtime: the step 2 four (create → read → list → delete, recoverable missing-note error, 20 concurrent creates, tool annotations) plus resources list/read and a deleted note answering with an error, plus the `summarize_notes` prompt listing and filling.

### How to run, test and deploy

```powershell
cd step-03-resources-and-prompts
npm install
npm run dev        # wrangler dev, http://localhost:8787/mcp
npm run typecheck  # wrangler types && tsc --noEmit
npm test           # vitest run, inside the Workers runtime
npm run deploy     # wrangler deploy
```

## Session log

### 2026-12-10 — Inspector evidence captured
- Done: re-checked the live server first (`tools/list` 4 tools, `resources/list` the "Supplier call" note, `resources/templates/list` `note://{id}`, `prompts/list` `summarize_notes`), then ran the MCP Inspector web UI (v2.18.0) against `https://learn-mcp-step-03.mehdi-stockroom.workers.dev/mcp` with `--transport http --protocol-era modern`, so the session ran on the 2026-07-28 era (the `MODERN` badge in the message log).
- Done: **Resources** → read `note://bb0cf096-…` "Supplier call", saved as `claude.png`; **Prompts** → `summarize_notes` with `tag=supplier`, saved as `inspector-prompt.png`. Both show the request as `COMPLETE` (`RESOURCES/READ`, `PROMPTS/GET`) in the log, and the prompt text matches what `prompts/get` returns directly.
- Failed: the first resource capture was pasted into the chat but never saved to disk, so the view was re-read and saved properly as `claude.png`.
- Fixed / decided: the screenshot included the browser address bar with the local Inspector API token in the query string, so the chrome was cropped off before committing; the token is local-only and short-lived, but it has no place in a fork.
- Next session starts here: the ChatGPT check (what ChatGPT shows for resources and prompts), the three Reflection lines, then commit + tag `step-03-done` in GitHub Desktop.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-10 — ChatGPT check
- Done: added the step 03 URL as a custom MCP server in ChatGPT (Plugins) and asked "share my notes and read supplier notes"; captured `chatgpt.png`. ChatGPT called the tools straight away — "Listed notes from Mehdhi Stockroom 03", "Read supplier and paper order notes" — and answered with the 2 notes it found.
- Finding: ChatGPT works with the tools but offers no resource list to attach from and no prompt menu, the same as claude.ai free, so resources and prompts are evidenced in the MCP Inspector, which this step's checklist allows.
- Noted: both the step 02 and step 03 connectors are still connected in ChatGPT, so one of its steps read "Listed notes from both stockrooms"; the step 03 answers came from the step 03 URL.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-09 — Paused at the Inspector screenshot
- Done: copied step 02 into `step-03-resources-and-prompts/` (Worker `learn-mcp-step-03`, own KV namespace `learn-mcp-step-03-notes`, `compatibility_date` `2026-12-09`); added `note://{id}` resources, the list-changed notification and the `summarize_notes` prompt; typecheck clean, 7/7 tests; deployed version `6f9fecd6` and checked live; switched the claude.ai connector to the step 03 URL and saved a note that then appeared as `note://bb0cf096-…` "Supplier call"; launched the MCP Inspector web UI on `http://127.0.0.1:6274` against the live server.
- Failed (exact error): nothing new beyond the `subscriptions/listen` header errors recorded in the entry below; the Inspector screenshot itself is `unknown — check` (the browser was opened, but no capture was saved).
- Fixed / decided: claude.ai free shows the tool call only, with no way to attach a `note://` resource and no prompt menu, so the Inspector is the evidence this step's checklist accepts; `NOTES.md` for step 03 written with status, build notes and the three primitive definitions.
- Next session starts here: in the Inspector, connect to the live `/mcp`, use **Resources** to list and read `note://…`, run `summarize_notes` from **Prompts**, save the capture as `step-03-resources-and-prompts/claude.png` (or an Inspector-named file), check what ChatGPT shows for resources and prompts, then commit and tag `step-03-done`.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-09 — Step 03 built, deployed, and resources/prompt verified
- Done: copied step 02 into `step-03-resources-and-prompts/` with its own Worker and KV namespace and today's date; added the `note://{id}` resource template, the list-changed notification on create and delete, and the `summarize_notes` prompt; typecheck clean, 7/7 tests pass; deployed (version `6f9fecd6`) and checked live: `prompts/list` returns `summarize_notes`, `resources/templates/list` returns `note://{id}`, and a note saved from claude.ai appeared in `resources/list` as `note://bb0cf096-…` named "Supplier call".
- Verified the notification for real: held a `subscriptions/listen` stream open against `npm run dev` with `notifications: { resourcesListChanged: true }`, created a note, and the stream received `notifications/resources/list_changed`.
- Failed (exact finding): a plain curl `subscriptions/listen` first answered `{"error":{"code":-32601,"message":"Method not found"}}`; with the version in `_meta` only it answered `-32020 … the required MCP-Protocol-Version header is absent`, then `… the required Mcp-Method header is absent`. Without those headers the request is treated as 2025-era traffic, where the method does not exist.
- Fixed / decided: a modern request needs `MCP-Protocol-Version: 2026-07-28` **and** the method headers (`Mcp-Method: subscriptions/listen`, or `tools/call` with `Mcp-Name`), alongside `_meta` carrying the protocol version and client capabilities. Recorded here because the step's curl example is easy to get wrong.
- Client finding: in claude.ai (free, web) a saved note shows the tool call with its request and response, but no visible way to attach `note://…` as a resource and no prompt menu. The checklist allows the MCP Inspector for this, so it is evidence, not a failure.
- Next session starts here: run the MCP Inspector against the live `/mcp`, list and read a resource, run `summarize_notes`, save the screenshot; check what ChatGPT shows for resources and prompts; write the Reflection lines; commit + tag `step-03-done`.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

## What the three primitives are for

- **Tools** are chosen by the *model*: it decides to call `list_notes` while answering.
- **Resources** are chosen by the *host app or the user*: attaching "Supplier call" to a chat is a resource read.
- **Prompts** are chosen by the *user* from a menu: `summarize_notes` is started by a person, then filled in.

## Done by hand or skipped

- No `.dev.vars`: this step has no secrets, only a KV binding.
- claude.ai (free) is the only connector slot, so step 03 replaced step 02 there; step 01 and 02 stay deployed for grading.

## Reflection

- **What I learned:** How to add data to an MCP server. The notes are now data the server serves at `note://{id}` as resources, and the same notes are what the tools read and write, so the model and the client see one set of notes.
- **What was hard and how I got past it:** Getting the resources and prompts to show up from Claude. The free claude.ai connector showed the tool calls but gave me no way to attach a note as a resource and no prompt menu, so I checked both in the MCP Inspector, where a resource read and `summarize_notes` both came back `COMPLETE`. ChatGPT behaved the same way: the tools worked, but there was no place to see resources or prompts.
- **What I will learn next on my own:** How to make the server secure, which is step 04: sign-in with Better Auth, companies and roles, so only the right person in the right company can reach these notes.
