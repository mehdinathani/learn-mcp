# Before Step 01 — Setup Checklist (zero-cost / OpenCode route)

**Date written:** 2026-12-06
**Machine:** Windows (PowerShell) · **Repo:** `C:\mehdibackup\GIAIC\learn_mcp\learn-mcp`
**Fork:** https://github.com/mehdinathani/learn-mcp
**Route:** free tools, per `docs/quratulain-zero-cost-ai-workflow.md`

Work through this top to bottom. Tick a box only when the **verify** line shows the expected result. Commands are PowerShell.

---

## Status at a glance

| Item | Status |
| --- | --- |
| Fork cloned and tracking `origin/main` | ✅ Done |
| Node.js 24.22.1+ | ❌ **v24.11.0 found — upgrade needed** |
| npm | ✅ 11.6.1 |
| Git | ✅ 2.51.2 |
| Wrangler | ✅ 4.171.0 |
| Cloudflare account | ❓ Not checked (browser) |
| Neon account | ❓ Not checked (browser) |
| GitHub Desktop | ❌ **Not installed** |
| MCP Inspector | ✅ Runs (`--help` works) |
| OpenCode | ✅ v2.1.2 |
| OpenCode permission rules | ⚠️ None set in config |
| Step 00 `NOTES.md` | ✅ Created, checks 3/5/6 still blank |
| Step 00 commit + tag `step-00-done` | ⏳ Not yet |

---

## Phase 0 — Fix Node.js first (blocker)

The bootcamp requires **Node 24.22.1 or later** (the MCP Inspector refuses older 24.x releases). You have **v24.11.0**. Latest 24.x today is **24.23.0**; winget's Node 24 package is **24.22.3** — either is fine.

- [ ] **0.1 Upgrade Node.** Pick one:

  ```powershell
  # Option A — winget (approve the UAC prompt if it appears)
  winget install --id OpenJS.NodeJS.24 --accept-package-agreements --accept-source-agreements
  ```

  Or download the **24.x LTS** installer from https://nodejs.org/en/download and run it.

- [ ] **0.2 Verify.** Open a **new** PowerShell window:

  ```powershell
  node --version   # expected: v24.22.3 or newer (v24.23.0 if from nodejs.org)
  npm --version    # expected: a version number
  ```

- [ ] **0.3 Restart your terminals and OpenCode** so they pick up the new `node` on `PATH`.

> Why the upgrade matters: `npx @modelcontextprotocol/inspector --help` did run on 24.11.0, but the bootcamp's bar is 24.22.1+, and the Inspector is the tool that proves your server really works from Step 01 on. Don't start Step 01 on an unsupported Node.

---

## Phase 1 — Free accounts (manual, in the browser)

Create these yourself. I should never sign in to accounts for you, and you should never paste keys into a chat.

- [ ] **1.1 GitHub.** Already done — you forked and cloned `mehdinathani/learn-mcp`.
- [ ] **1.2 Cloudflare.** Sign up at https://dash.cloudflare.com/sign-up (free plan, no credit card). Do **not** create Workers, KV, D1 or queues yet; Step 01 creates what it needs. Verify: you can sign in and see the dashboard.
- [ ] **1.3 Neon.** Sign up at https://neon.com/ (Free plan). Do **not** create a project yet; Step 05 does. Verify: you can sign in and see the console.
- [ ] **1.4 Claude free plan — custom connector check.** Open https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp and look for **Settings → Connectors → Add custom connector** in the free claude.ai account. You don't need a server yet; just confirm the option exists. Menu names may change.
- [ ] **1.5 ChatGPT free plan — custom MCP check.** Read https://developers.openai.com/api/docs/guides/custom-mcp-server. Confirm your plan/workspace lets you add a custom MCP server (in **ChatGPT Plugins**, formerly developer mode).
- [ ] **1.6 Record the result.** In `NOTES.md` → *Done by hand or skipped*, write today's date and whether each free plan can add a connector. If one can't, the fallback is MCP Inspector + the other client, and you say so honestly.

> Check connector support **now**, not on the day you need it. Free-plan features change; write down the date you checked.

---

## Phase 2 — Desktop tools

- [ ] **2.1 GitHub Desktop (currently NOT installed).**
  1. Download from https://desktop.github.com/download/ and install.
  2. Sign in with your GitHub account.
  3. **File → Add Local Repository…** → choose `C:\mehdibackup\GIAIC\learn_mcp\learn-mcp`.
     (Use *Add*, not *Clone* — the folder already exists.)
  4. Verify: the app shows the repo, branch `main`, and no uncommitted changes except your new `NOTES.md` / this file.

  > The bootcamp uses GitHub Desktop for your Git work (diff, commit, tag, push). `git` CLI is a fallback; Claude/OpenCode never commits.

- [ ] **2.2 Node + npm.** Done in Phase 0.

- [ ] **2.3 MCP Inspector.** No install needed:

  ```powershell
  npx @modelcontextprotocol/inspector --version   # prints the Inspector version
  ```

  For Step 01 you'll run it (plain `npx @modelcontextprotocol/inspector`) and point it at `http://localhost:8787/mcp`.

---

## Phase 3 — Finish Step 00 (readiness check)

Your `step-00-readiness-check/NOTES.md` is created. Checks 2 and 4 are verified; 1, 3, 5, 6, 7 still need you.

- [ ] **3.1 Check 3 — Reading TypeScript.** Read the function in `step-00-readiness-check/README.md` and answer **without running it**:
  1. What does `checkStock({ sku: "A-1", quantity: 2.5 }, url)` return, and why?
  2. Why is there an `await` before `fetch`?
  3. What does it return if the stock service answers `404`?

- [ ] **3.2 Check 5 — SQL basics.** Given the `customers` / `orders` tables in the README, what single row does the query return, and why does Lahore Traders not appear?

- [ ] **3.3 Check 6 — Secrets.** In your own words: where does `NEON_URL` come from **locally**, where **in production**, and what is the **first** thing you do after pushing a real key to a public fork?

- [ ] **3.4 Write your answers** into the matching blanks in `NOTES.md`.

- [ ] **3.5 Check 7 — working with an AI agent (adapted).** The check is written for a Claude project. On this route the equivalent is OpenCode:
  - it reads `AGENTS.md` at the repo root,
  - it asks before editing files and running commands,
  - it never commits or pushes,
  - no keys or `.dev.vars` go into the chat.

  Optional (recommended): make least-access explicit. OpenCode v2.1.2 uses the V2 `permissions` format. Add this **alongside** the existing `mcp` key in `C:\Users\MEHDI\.config\opencode\opencode.json` — do not replace your `mcp` block:

  ```jsonc
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },
    { "action": "edit", "resource": "*", "effect": "ask" },
    { "action": "shell", "resource": "git push *", "effect": "deny" }
  ]
  ```

  Verify it loads: restart OpenCode and ask it to read `AGENTS.md` and say which permissions it has. Reference: https://opencode.ai/docs/permissions/

- [ ] **3.6 Commit, tag and push — do this yourself in GitHub Desktop.**
  1. **Changes** tab → read the diff of `NOTES.md` (and this file) → say in one sentence what changed.
  2. Summary: `step-00: readiness check` → **Commit to main**.
  3. **History** tab → right-click the commit → **Create Tag…** → name it `step-00-done` → push the tag.
  4. Click **Push origin**.
  5. Verify on https://github.com/mehdinathani/learn-mcp: the commit is in history and the tag appears under **Tags**.

- [ ] **3.7 Reflection.** End `NOTES.md` with three lines in your own words: what you learned, what was hard and how you got past it, what you will learn next on your own.

---

## Phase 4 — Start Step 01 (only after Phase 3 is ticked)

- [ ] **4.1** Read `step-01-hello-world/README.md` and its **Learn first** links.
- [ ] **4.2** Create `step-01-hello-world/NOTES.md` from the template (plan first, before asking for code).
- [ ] **4.3** In OpenCode, start with: *"Read AGENTS.md, step-01-hello-world/README.md and NOTES.md. Give me a plan only; don't change files."*
- [ ] **4.4** Build one increment at a time, and after each: `npm run typecheck`, `npm test` (once it exists), and the MCP Inspector. Paste exact errors back — never "it's broken, fix it".

---

## What I found on this machine (evidence log)

| Check | Command run | Result |
| --- | --- | --- |
| Node | `node --version` | `v24.11.0` → **too old** (needs 24.22.1+) |
| npm | `npm --version` | `11.6.1` ✅ |
| Git | `git --version` | `2.51.2.windows.1` ✅ |
| Wrangler | `npx --yes wrangler --version` | `4.171.0` ✅ |
| HTTP/JSON | `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp` | `HTTP/1.1 200 OK`, `Content-Type: application/json; charset=utf-8`, `default_branch: main` ✅ |
| Fork/remote | `git remote -v` | `origin https://github.com/mehdinathani/learn-mcp.git` ✅ |
| Working tree | `git status --porcelain` | clean (before `NOTES.md` was created) |
| Tags | `git tag` | none → `step-00-done` still to add |
| GitHub Desktop | filesystem + registry scan | **not installed** |
| OpenCode | `opencode --version` | `v2.1.2` |
| OpenCode config | keys of `~/.config/opencode/opencode.json` | only `mcp`; **no permission rules** |
| Inspector | `npx @modelcontextprotocol/inspector --help` | runs, prints usage ✅ |

---

## Free-plan verification log (fill in as you check)

| Service | What to confirm | Where | Date checked | Result |
| --- | --- | --- | --- | --- |
| OpenCode free models | A free model is available | https://opencode.ai/docs/models/ | | |
| Cloudflare Workers | Free plan, 100k requests/day | https://developers.cloudflare.com/workers/platform/pricing/ | | |
| Workers AI | Free daily allowance (step 08) | https://developers.cloudflare.com/workers-ai/platform/pricing/ | | |
| Neon | Free plan, 0.5 GB/project (step 05) | https://neon.com/pricing | | |
| GitHub Actions | Free on a public fork | https://docs.github.com/en/billing/managing-billing-for-your-products/managing-billing-for-github-actions/about-billing-for-github-actions | | |
| Claude connector | Free plan can add a custom connector | https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp | | |
| ChatGPT connector | Plan can add a custom MCP server | https://developers.openai.com/api/docs/guides/custom-mcp-server | | |
| Stripe | Test mode only (step 20) | https://docs.stripe.com/testing | | |

---

## Never do these

- **Never paste** keys, passwords, connection strings or `.dev.vars` into any model or chat.
- **Never let the AI commit, tag or push.** You do it in GitHub Desktop.
- **Never edit bootcamp-owned files**: root `README.md`, `AGENTS.md`, `SUBMITTING.md`, `.claude/skills/`, or any step's `README.md`. Your notes go in that step's `NOTES.md`.
- **Don't create** Cloudflare/Neon resources before the step that needs them (free-plan limits).
- **Don't share** one step's KV/D1/Neon branch/queue with another step.
- **Don't deploy** until a step asks for it. A deploy publishes a public URL.

## Stop and ask before

- installing or upgrading software (Node, GitHub Desktop),
- creating or deleting Cloudflare/Neon resources,
- anything that costs money or uses a real card,
- any change touching sign-in, billing or another company's data.

## Command cheat sheet (PowerShell)

```powershell
cd C:\mehdibackup\GIAIC\learn_mcp\learn-mcp

node --version; npm --version; git --version
npx wrangler --version
npx @modelcontextprotocol/inspector --version

# Inside a step folder, later:
cd step-01-hello-world
npm install
npm run dev        # local Worker (wrangler dev), usually http://localhost:8787
npm run typecheck
npm test
```

## Rough time

| Phase | Time |
| --- | --- |
| 0 — Node upgrade | 10–15 min |
| 1 — accounts + connector checks | 15–20 min |
| 2 — GitHub Desktop + Inspector | 10 min |
| 3 — Step 00 answers + commit/tag/push | 30–45 min |
| **Total before Step 01** | **about 1–1.5 hours** |

---

*Companion file to `NOTES.md`. Back to [Step 00](README.md) · [Roadmap](../README.md#roadmap) · [Step 01](../step-01-hello-world/).*
