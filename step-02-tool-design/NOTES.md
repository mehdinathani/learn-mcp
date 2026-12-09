# Step 02 — Notes

**Live server:** https://learn-mcp-step-02.mehdi-stockroom.workers.dev/mcp

**Status:** built, deployed and tested in both clients (five prompts in claude.ai, `list_notes` in ChatGPT), screenshots saved, one live bug found and fixed; waiting only on the reflection lines, then commit + tag `step-02-done`.

## What I built

The step 1 server, refactored into Stockroom's notes toolset, with the notes stored in Workers KV instead of the Worker's memory.

- **Worker:** `learn-mcp-step-02`, `compatibility_date` `2026-12-08`, KV namespace `learn-mcp-step-02-notes` bound as `NOTES` (id `6fd73969ec924e6ba8689817ad8ea06e`) — its own namespace, not step 3's.
- **Tools:** `list_notes` (optional `limit` 1–50, default 20; returns id, title and time only), `get_note` (UUID id, full text), `create_note` (title ≤ 100 chars, text ≤ 10,000), `delete_note` (UUID id, destructive).
- **Tool design:** names are verbs in the user's words (`write down`, `read`, `delete`); the first sentence of each description says *when* to use it; ids are `z.string().uuid()` so a wrong id fails before the handler runs; every tool returns `outputSchema` + `structuredContent` + a short text summary.
- **Annotations:** `readOnlyHint` on `list_notes` and `get_note`; `delete_note` is `destructiveHint: true, idempotentHint: true`; `create_note` is neither read-only nor idempotent.
- **Errors:** a missing note returns `isError` with *"There is no note with id "…". Call list_notes to see the ids you can read…"* — recoverable, not a throw.
- **Statelessness:** nothing is kept in module scope. `createMcpHandler` is created once; `createServer()` builds a fresh `McpServer` per request; state lives in KV under `note:<id>`.
- **Comparison:** `src/bad-example.ts` holds a deliberately bad tool (vague name, no description, `z.any()`), never registered, and `TOOL-DESIGN.md` explains the difference decision by decision.
- **Tests:** 4 tests in the Workers runtime (`@cloudflare/vitest-plugin`): the full create → read → list → delete path, a recoverable missing-note error, 20 concurrent creates staying apart, and `tools/list` checking names, descriptions and annotations.

### How to run, test and deploy

```powershell
cd step-02-tool-design
npm install
npm run dev        # wrangler dev, http://localhost:8787/mcp
npm run typecheck  # wrangler types && tsc --noEmit
npm test           # vitest run, inside the Workers runtime
npm run deploy     # wrangler deploy
```

## Session log

### 2026-12-09 — Client loop done; a real bug found live and fixed
- Done: switched the single free-plan claude.ai connector from the step 01 URL to the step 02 URL; ran all five prompts (create → list → get → delete → get) and connected the server in ChatGPT as a custom MCP server, where `list_notes` answered in a rendered card; saved `claude.png` (tool call plus its structured response) and `chatgpt.png`.
- Failed (exact finding): asked to *"Show me the full text of the delivery note"*, the model answered that it had no ids — *"the list returned only titles, both times I checked"* — and could not call `get_note`. The ids were in `structuredContent` only; the text summary listed titles alone, so a client that passes the model only the text gave it nothing to call `get_note` with.
- Fixed / decided: the `list_notes` text summary now lists every note as `- "title" (id <uuid>)`, with a comment saying why (the description already promised ids). Typecheck and 4/4 tests stayed green, redeployed (version `3745d458`), and the same question then returned ids and opened the note.
- Also noted: Claude deleted the note without asking, even though `delete_note` carries `destructiveHint: true` — the host does not have to prompt. That is why step 16 puts the confirmation in the server (elicitation) instead of trusting the client.
- Next session starts here: write the three Reflection lines, then commit step 01 and step 02 and push, tag `step-01-done` and `step-02-done`, and submit the form once with the step 02 live URL.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-08 — Step 02 deployed; paused before the client loop
- Done: built `step-02-tool-design` from step 01 with its own Worker (`learn-mcp-step-02`) and KV namespace `learn-mcp-step-02-notes`; four notes tools with output schemas, annotations and recoverable errors; `TOOL-DESIGN.md` bad-vs-good comparison; typecheck exit 0, 4/4 Vitest tests pass; deployed and verified live with `tools/list` plus a real `create_note` → `list_notes` round trip.
- Failed (exact error): a live `curl` with an inline nested JSON body returned `{"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error: Invalid JSON"},"id":null}` — PowerShell mangled the escaped quotes.
- Fixed / decided: sent the body from a JSON file with `--data-binary "@file"`. Nothing else failed. **Not committed:** every file in `step-01-hello-world/` and `step-02-tool-design/` is still untracked (`git status --short` shows only `??` entries; `git diff --stat` is empty).
- Next session starts here: swap the single claude.ai connector to `https://learn-mcp-step-02.mehdi-stockroom.workers.dev/mcp`, run the five prompts listed below, save `claude.png` and `chatgpt.png`, write the three Reflection lines, then commit + tag `step-01-done` and `step-02-done` in GitHub Desktop.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-08 — Step 02 built and deployed
- Done: created the step 02 folder with its own Worker name and KV namespace; wrote the four notes tools with tight schemas, output schemas, annotations and recoverable errors; added `TOOL-DESIGN.md` and the bad-tool comparison; 4/4 tests pass, typecheck exit 0; deployed to `https://learn-mcp-step-02.mehdi-stockroom.workers.dev/mcp` and verified live with `tools/list` and a real `create_note` → `list_notes` round trip.
- Failed (exact error): a `curl` call with a nested JSON body through PowerShell returned `{"error":{"code":-32700,"message":"Parse error: Invalid JSON"}}` — the shell mangled the escaped quotes.
- Fixed / decided: sent the body from a JSON file with `--data-bytes "@file"` instead of inline. Also decided the notes tools get **no** output schema mismatch: the SDK validates `structuredContent` against `outputSchema`, so both must be changed together.
- Next session starts here: swap the single claude.ai connector (free plan allows one) from the step 01 URL to the step 02 URL, add a custom MCP server in ChatGPT, run the five prompt trials below, save `claude.png` and `chatgpt.png`, then commit and tag `step-02-done`.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

## Five prompts to try in Claude and ChatGPT

Worded as a user would, never naming a tool. The right tool is in brackets.

1. "Write down that Rana wants the paper order moved to Thursday morning." [create_note]
2. "What notes do I have?" [list_notes]
3. "Show me the full text of the delivery note." [get_note, after picking the id from the list]
4. "Delete the delivery note." [delete_note — the host should ask before running it]
5. "Read me the note I just saved." [get_note]

If a tool is never picked, change the words in its name or the start of its description, not the schema.

## Done by hand or skipped

- No `.dev.vars`: this step has no secrets, only a KV binding.
- KV is eventually consistent (up to a minute across regions); fine for notes, and why business data moves to Postgres in step 5.
- Free plan: KV free tier (1 GB, generous read allowance). One namespace per step, as the bootcamp requires.

## Reflection

- **What I learned:** How to create an MCP server and connect it to both Claude and ChatGPT, and how a tool call actually goes out and fetches data.
- **What was hard and how I got past it:** Nothing has been really hard yet. The one surprise was the notes list coming back without ids, so the model could not open a note; we fixed it by putting the ids in the text reply as well.
- **What I will learn next on my own:** How to keep my data secure, so my notes are only visible to me and not to other people.
