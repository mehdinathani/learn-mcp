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

## Tool versions (checked 2026-12-06)

| Tool | Version found | Meets the bootcamp's bar? |
| --- | --- | --- |
| `node` | v24.11.0 | ❌ No — needs 24.22.1 or later (latest 24.x is 24.23.0) |
| `npm` | 11.6.1 | ✅ Yes |
| `git` | 2.51.2.windows.1 | ✅ Yes |
| `npx wrangler` | 4.171.0 | ✅ Yes |

## The seven checks

| # | Check | Passed? | Evidence / what I read |
| --- | --- | --- | --- |
| 1 | Git and GitHub | ⏳ Pending commit/tag | Fork `mehdinathani/learn-mcp` is cloned and tracking `origin/main`. Still to do in GitHub Desktop: read the diff, commit `step-00: readiness check`, tag `step-00-done`, push. |
| 2 | The terminal | ⏳ Node upgrade pending | Versions print (see table). `$env:STOCKROOM_ENV = "dev"` showed `dev` in the same shell and was empty in a fresh shell, because environment variables belong to one process/session. Node is below the bootcamp's 24.22.1 minimum, so upgrade before using the MCP Inspector for real. |
| 3 | Reading TypeScript | ⏳ My answers below | Answers: (1) … (2) … (3) … |
| 4 | HTTP, JSON and APIs | ✅ Verified | `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp` → `HTTP/1.1 200 OK`, `Content-Type: application/json; charset=utf-8`, `"default_branch": "main"`. A missing repo would return `404 Not Found`. `Authorization: Bearer <token>` identifies the caller without putting the secret in the URL. |
| 5 | SQL basics | ⏳ My answer below | Answer: … |
| 6 | Keeping secrets safe | ⏳ My answers below | Answers: local → `.dev.vars` (git-ignored, commit `.dev.vars.example` with placeholders); production → `wrangler secret put NEON_URL`; leaked key → **rotate it first** (new key, revoke old), deleting the commit is not enough. |
| 7 | Working with Claude in a Claude project | ⏳ Adapted, see below | Zero-cost route: OpenCode v2.1.2 instead of a Claude project. Equivalent test: agent reads `AGENTS.md`, asks before commands/edits, never commits or pushes. Permission rules to add (§3.5 of `BEFORE-STEP-01.md`). |

### Check 3 — my answers
1. …
2. …
3. …

### Check 5 — my answer
…

## Problems and fixes

| Problem | Exact evidence | Fix |
| --- | --- | --- |
| Node.js below the bootcamp's bar | `node --version` → `v24.11.0`; the README requires 24.22.1+ for the MCP Inspector (`--help` did run, but don't rely on an unsupported version) | Upgrade to Node 24.23.0 (or `OpenJS.NodeJS.24`, 24.22.3 via winget), then re-run `node --version` in a new shell |
| GitHub Desktop not installed | No file at `%LOCALAPPDATA%\GitHubDesktop\GitHubDesktop.exe`, no uninstall registry entry | Install from https://desktop.github.com/download/, sign in, **File → Add Local Repository…** → this repo |
| OpenCode has no permission rules | `~/.config/opencode/opencode.json` has only an `mcp` key — no `permissions` block | Add the `permissions` rules in `BEFORE-STEP-01.md` §3.5 (ask before shell/edit, deny `git push`), then restart OpenCode and check |

## Done by hand or skipped / route adaptations

- **Agent:** OpenCode with a free model instead of Claude Code in a Claude project, per the Quratulain Zero-Cost AI Workflow. Safeguards kept: `AGENTS.md` read at the start, permission prompts on, no commits or pushes by the AI, no keys pasted into the model.
- **Check 7 is phrased for a Claude project.** Adapted meaning for this route: the agent works on this folder, reads `AGENTS.md`, proposes a plan before editing, asks before running commands, and never commits. Client testing will use the free plans of claude.ai and ChatGPT (confirm they can add a custom connector before Step 01).
- **Nothing skipped yet.**

## Session log (newest first)

### 2026-12-06 — Step 00 setup
- **Done:** read `README.md` and `AGENTS.md`; checked tool versions; verified the HTTP/JSON check live; created this `NOTES.md` and `BEFORE-STEP-01.md`.
- **Failed:** Node `v24.11.0` (needs 24.22.1+); GitHub Desktop not installed; OpenCode has no permission rules.
- **Fixed / decided:** fixes written in `BEFORE-STEP-01.md` (Phases 0 and 2; §3.5 for permissions).
- **Next session starts here:** upgrade Node → install GitHub Desktop → answer checks 3, 5, 6 → commit, tag `step-00-done`, push.
- **Model used:** `deepseek-v4.1-flash-free` in OpenCode.

## Reflection (write these yourself, in your own words)

- **What I learned:**
- **What was hard and how I got past it:**
- **What I will learn next on my own:**
