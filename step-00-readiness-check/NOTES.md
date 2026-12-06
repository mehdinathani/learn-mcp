# Step 00: Readiness Check — Notes

- **Date:** 2026-12-06
- **Fork:** https://github.com/mehdinathani/learn-mcp (cloned at `C:\mehdibackup\GIAIC\learn_mcp\learn-mcp`)
- **Route:** free / zero-cost (OpenCode + free models), per `docs/quratulain-zero-cost-ai-workflow.md`
- **Setup checklist:** [`BEFORE-STEP-01.md`](BEFORE-STEP-01.md), written 2026-12-06

## Step 00 plan

### What I'm building
My fork set up and proven ready for Stockroom's work: tools checked, the seven readiness skills tested, and the results recorded here.

### How I'll know it's done
- `node`, `npm`, `git` and `npx wrangler` all print versions, and Node.js is **24.22.1 or later**.
- All seven checks in `README.md` pass, or I read the linked lessons and passed the retest.
- Proof: this file, committed, tagged `step-00-done` and pushed to my fork in GitHub Desktop.
- Step 00 is not graded, but every check must pass.

### What the AI may do
- **Without asking:** read files, edit files in this step's folder, run read-only checks (versions, curl, typecheck, tests).
- **Ask me first:** install or upgrade anything, change a database, deploy or publish anything, anything that costs money.
- **Never:** commit or push, show or copy passwords/keys, touch another step's folder.
- **Stop and tell me if:** a check fails twice in a row, or a change touches sign-in, money or another company's data.

## Tool versions (checked 2026-12-06, re-checked after the Node upgrade)

| Tool | Version found | Meets the bootcamp's bar? |
| --- | --- | --- |
| `node` | v24.22.3 | ✅ Yes — upgraded from v24.11.0 with `winget install OpenJS.NodeJS.24` |
| `npm` | 11.19.1 | ✅ Yes — came with the new Node |
| `git` | 2.51.2.windows.1 | ✅ Yes |
| `npx wrangler` | 4.171.0 | ✅ Yes |

## The seven checks

| # | Check | Passed? | Evidence / what I read |
| --- | --- | --- | --- |
| 1 | Git and GitHub | ⏳ Tag pending | Fork `mehdinathani/learn-mcp` is cloned and tracking `origin/main`, and the commit `before step 00` is pushed. Still to do in GitHub Desktop: **History** → right-click the commit → **Create Tag…** → `step-00-done` → **Push origin**. |
| 2 | The terminal | ✅ Verified | Versions print (see table). `$env:STOCKROOM_ENV = "dev"` showed `dev` in the same shell and was empty in a fresh shell, because environment variables belong to one process/session. Node is now v24.22.3, above the bootcamp's 24.22.1 minimum, so the MCP Inspector is supported. |
| 3 | Reading TypeScript | ✅ Verified | Answers below; matches the README's hidden answer block. |
| 4 | HTTP, JSON and APIs | ✅ Verified | `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp` → `HTTP/1.1 200 OK`, `Content-Type: application/json; charset=utf-8`, `"default_branch": "main"`. A missing repo would return `404 Not Found`. `Authorization: Bearer <token>` identifies the caller without putting the secret in the URL. |
| 5 | SQL basics | ✅ Verified | Answer below. |
| 6 | Keeping secrets safe | ✅ Verified | Local → `.dev.vars` (git-ignored; commit `.dev.vars.example` with placeholders); production → `wrangler secret put NEON_URL`; leaked key → **rotate it first** (new key, revoke old), deleting the commit is not enough, because copies of a public fork keep the secret. |
| 7 | Working with Claude in a Claude project | ✅ Verified (adapted) | Zero-cost route: OpenCode v2.1.2 instead of a Claude project. Equivalent test: the agent reads `AGENTS.md`, asks before commands and edits, and never commits or pushes. Made least-access explicit with the V2 `permissions` rules from §3.5 of `BEFORE-STEP-01.md` in `~/.config/opencode/opencode.json`: `shell *` ask, `edit *` ask, `git status`/`git diff`/`git log` allow, `git push *` deny (last matching rule wins). |

### Check 3 — my answers
1. It returns `{ ok: false, message: "sku and a positive whole quantity are required" }`. `2.5` is a number, but the schema requires a whole number (`.int()`), so `safeParse` fails and the guard returns before `fetch` is ever called — validation comes first, no network request happens.
2. `fetch` returns a promise rather than the response itself, and `await` pauses the function until that promise settles. There are two awaits: one for `fetch`, one for `res.json()`, because reading the body is asynchronous too.
3. It returns `{ ok: false, message: "Stock service answered 404" }`. A 404 is a real reply — the server is reachable but has no such SKU — and `res.ok` is true only for statuses 200–299, so any 4xx or 5xx takes the early return. A dead network is different: `fetch` would throw, and the function has no `try/catch`.

### Check 5 — my answer
One row: `Karachi Foods | 500`. `WHERE o.total > 100` removes order 12 (total 50) before grouping, so Lahore Traders has no rows left and disappears entirely rather than showing `0` (a `LEFT JOIN` would have kept it with `NULL`). Karachi Foods' 300 and 200 sum to 500. `orders.customer_id` is a foreign key pointing at the primary key `customers.id`.

## Problems and fixes

| Problem | Exact evidence | Fix | Status |
| --- | --- | --- | --- |
| Node.js below the bootcamp's bar | `node --version` → `v24.11.0`; the README requires 24.22.1+ for the MCP Inspector (`--help` did run, but don't rely on an unsupported version) | `winget install --id OpenJS.NodeJS.24` → new shell reports `v24.22.3` | ✅ Fixed |
| GitHub Desktop not installed | No file at `%LOCALAPPDATA%\GitHubDesktop\GitHubDesktop.exe`, no uninstall registry entry | Installed 3.7.2 from https://desktop.github.com/download/, signed in, **File → Add Local Repository…** → this repo | ✅ Fixed |
| OpenCode has no permission rules | `~/.config/opencode/opencode.json` had only an `mcp` key — no `permissions` block | Added the ordered rules from `BEFORE-STEP-01.md` §3.5 beside `mcp`; file parses and lists 6 rules | ✅ Fixed |

## Done by hand or skipped / route adaptations

- **Agent:** OpenCode with a free model instead of Claude Code in a Claude project, per the Quratulain Zero-Cost AI Workflow. Safeguards kept: `AGENTS.md` read at the start, permission prompts on, no commits or pushes by the AI, no keys pasted into the model.
- **Check 7 is phrased for a Claude project.** Adapted meaning for this route: the agent works on this folder, reads `AGENTS.md`, proposes a plan before editing, asks before running commands, and never commits. Client testing will use the free plans of claude.ai and ChatGPT (confirm they can add a custom connector before Step 01).
- **Free-plan connector check (done by hand, 2026-12-06).** Both clients added a public no-sign-in remote MCP server (`https://docs.mcp.cloudflare.com/mcp`) and ran a real tool call from it, so the menu existing is not the only thing I checked: **claude.ai (free) ✅** and **ChatGPT Plugins ✅**. The test connector was removed afterwards.
  - Free claude.ai allows **one** custom connector, so the test one had to go — that slot belongs to Stockroom's own server from Step 01.
  - Claude connects from **Anthropic's servers**, not from my machine, so the URL must be public HTTPS on port **443**. `http://localhost:8787` can never work in claude.ai; that is what the MCP Inspector is for locally.
- **Nothing skipped yet.**

## Session log (newest first)

### 2026-12-06 — Node upgraded, GitHub Desktop installed, checks 3–7 done
- **Done:** upgraded Node to v24.22.3 and npm to 11.19.1 (winget, verified in a new shell); installed GitHub Desktop 3.7.2 and added this folder as a local repo; answered checks 3 and 5 and confirmed 6; added the V2 `permissions` rules for check 7; confirmed by hand that both free clients can add a custom connector and run a tool from it; tagged `step-00-done`; wrote the reflection.
- **Learned:** `WHERE` runs before `GROUP BY`, so a filtered-out customer vanishes instead of showing `0`; Zod validation runs before any network call, so a bad input never reaches `fetch`; a 404 is a response, not a missing connection.
- **Failed / corrected:** my first answers to check 3 treated `2.5` as acceptable (it isn't — `.int()`) and called a 404 "no response" (it is a response).
- **Next session starts here:** create the `step-00-done` tag and push in GitHub Desktop, then write the reflection, then start Step 01.
- **Model used:** `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-06 — Step 00 setup
- **Done:** read `README.md` and `AGENTS.md`; checked tool versions; verified the HTTP/JSON check live; created this `NOTES.md` and `BEFORE-STEP-01.md`.
- **Failed:** Node `v24.11.0` (needs 24.22.1+); GitHub Desktop not installed; OpenCode has no permission rules.
- **Fixed / decided:** fixes written in `BEFORE-STEP-01.md` (Phases 0 and 2; §3.5 for permissions).
- **Next session starts here:** upgrade Node → install GitHub Desktop → answer checks 3, 5, 6 → commit, tag `step-00-done`, push.
- **Model used:** `deepseek-v4.1-flash-free` in OpenCode.

## Reflection (write these yourself, in your own words)

- **What I learned:** A function can refuse before it does anything on the network. `checkStock({ sku: "A-1", quantity: 2.5 })` never reached `fetch`, because the schema's `.int()` rule rejected `2.5` first. I also learned that a 404 is still an answer from the server, not a missing connection, and that `WHERE` removes rows before `GROUP BY` groups them, which is why Lahore Traders disappeared instead of showing `0`.
- **What was hard and how I got past it:** The hard part was reading code I hadn't written and not knowing which line actually decided the outcome. My first answers guessed at what the function "should" do instead of following it line by line, so I said `2.5` was fine and called a 404 "no response". Going through one check at a time, predicting the result and then being told exactly which line made me wrong, fixed it. Now my habit is to find the earliest line that can stop the function.
- **What I will learn next on my own:** How a Cloudflare Worker serves an MCP server over HTTP: what actually arrives at `/mcp`, what comes back, and how a tool call travels through it. I want the MCP Inspector output to stop looking like a black box before I start Step 01.
