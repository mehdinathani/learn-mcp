# Step 11 notes: Per-User State with Durable Objects

Live server: https://learn-mcp-step-11.mehdi-stockroom.workers.dev/mcp
Route: FDE Hackathon
Hours: in class 0 · at home 3 · total 3
Defence video: not recorded (hackathon route; Step 11 is not a defence milestone)

## What I built and how to run it

Step 10's multi-tenant server now keeps each signed-in user's short-lived exact
state in a `UserState` Durable Object, declared with
`exports.durableObject({ storage: "sqlite" })` and bound as `USER_STATE` in
`cloudflare.config.ts`. One object exists per company-and-user pair, named by
`tenantObjectName(tenant)` as `org:<orgId>:user:<userId>`. The Worker never
keeps this state in module memory.

The object stores two things in SQLite-backed Durable Object storage, each
updated inside `ctx.storage.transaction`:

- **A draft order** built over several MCP calls: optional customer,
  order number and order date, plus product lines. Adding the same product
  again merges quantities into the same line (case-insensitive). Limits are
  50 lines and 100,000 units per line. Every change bumps a `version` and sets
  a 24-hour alarm; `alarm()` clears a draft untouched for 24 hours and
  reschedules if the draft changed after the alarm was set. Reads also remove
  an expired draft if an alarm was delayed.
- **A per-user write-tool rate limit:** at most 20 write-tool calls per user
  per 60 seconds, stored as the timestamps of recent accepted calls. The
  read-modify-write runs in one transaction, so simultaneous calls cannot both
  read the same old count.

New MCP tools:

- `add_to_draft` (write): add a product and quantity to the user's draft, with
  optional `customer`, `orderNumber` and `orderedOn`. Products are validated
  against the catalogue when the draft is submitted, not when added, so a
  draft can hold a product name for correction later.
- `view_draft` (read-only): show the current draft, or say there is none.
- `clear_draft` (write): discard the draft and its alarm.
- `submit_draft` (write): validate the draft, create the real order in Neon
  through the existing `createOrder` logic (so row-level security and tenant
  routing still apply), and clear the draft only after the order is saved.
  Clearing uses the draft `version`, so a line added while the submit was
  saving is kept instead of silently discarded. Failed validation keeps the
  draft for correction.

Every existing write tool also calls `checkWriteLimit(tenant)` at the start
before changing anything. When the limit is reached, the tool returns a
recoverable error:

`Write rate limit reached: at most 20 write-tool calls per user per minute. Try again in N seconds. Read-only tools still work.`

Read-only tools never call `checkWriteLimit`.

### How to run and test

```powershell
cd step-11-durable-objects
npm install
npm run typecheck      # build widgets, cf workers types, root and widget tsc
npm test               # build widgets, then Vitest in the Workers runtime
npm run deploy         # build widgets, then cf deploy
```

## Resource and deployment notes

- New Step 11 resources: Worker `learn-mcp-step-11`
  (`learn-mcp-step-11.mehdi-stockroom.workers.dev`), D1 auth database
  `learn-mcp-step-11-auth` (`5b65cea1-84ef-4049-b50d-6260a398938b`) with auth
  migrations applied and accounts/companies copied from Step 10, KV namespace
  `learn-mcp-step-11-settings` (`d4e1e43b54244c36b4bcb07d381c31d0`), Neon
  branches `step-11` (shared) and `step-11-enterprise` (dedicated), Hyperdrive
  configs `learn-mcp-step-11-shared` (`b85c09b859c446fa843e9452805b8915`) and
  `learn-mcp-step-11-enterprise` (`bdae704d3fd34628975d757e60994caa`) with
  caching disabled, and Durable Object namespace
  `learn-mcp-step-11_UserState` (`c60607d69e37411ca01931e09fc88e02`, class
  `UserState`, `use_sqlite: true`). Step 10 resources were left untouched.
- The Worker holds `BETTER_AUTH_URL`
  (`https://learn-mcp-step-11.mehdi-stockroom.workers.dev`) and
  `BETTER_AUTH_SECRET` as Worker secrets. They were uploaded from a temporary
  local secrets file that was deleted afterwards; no secret values or local
  environment files are tracked.
- Live checks:
  - `POST /mcp` without a token returns HTTP 401 with
    `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-11.mehdi-stockroom.workers.dev/.well-known/oauth-protected-resource/mcp"`.
  - Protected-resource metadata, `/api/auth/.well-known/openid-configuration`
    and `/api/auth/jwks` all return 200.
- `npm run typecheck` passes.
- `npx vitest run test/user-state.test.ts`: **5/5 passed**, covering same user
  in two companies getting different objects, a draft built over several calls
  and submitted as a real order, validation failure keeping the draft, 24-hour
  expiry, and exactly 20 of 25 simultaneous writes accepted with a recoverable
  error while read-only `view_draft` still works.
- `npm test`: **11 test files, 75 tests passed** on the final pre-commit
  run, including `test/user-state.test.ts` (5/5) and
  `test/tenant-isolation.test.ts` (15/15).

## Client testing

- **Claude:** connected to the Step 11 connector as `mehdinathani1` (admin of
  the shared company). Asked Claude to choose a real customer/product and
  start a draft with 2 units: draft for City Books (Peshawar), Ink cartridge
  black x 2. A second message added 3 more units with `add_to_draft` and
  `view_draft` showed 5 units (2 + 3). `submit_draft` created order
  `ORD-20261230-3008A2`, total `12,000` (5 x 2,400), `view_draft` showed the
  draft cleared, and `list_orders` showed the new order. Screenshots:
  `claude.png`, `claude-2.png`, `claude-3.png`, `claude-4.png`.
  Rate-limit test: 35 parallel `add_to_draft` calls produced 20 successes and
  15 refusals. The first refusal quoted:
  `Write rate limit reached: at most 20 write-tool calls per user per minute. Try again in 50 seconds. Read-only tools still work.`
  `view_draft` still worked and showed the 20 accepted Rate Test lines.
  Screenshots: `claude-5.png`, `claude-6.png`, `claude-7.png`.
- **ChatGPT:** connected as `mehdinathani2`, choosing the enterprise company
  (company B). ChatGPT started a draft for Apex Distributors (Multan), A4
  paper ream x 2 (`Saved as draft`), then added 3 more units in a second
  message with `add_to_draft` and verified with `view_draft`. `submit_draft`
  created `ORD-20261230-B96F26`, total `4,250` (5 x 850), and `list_orders`
  showed the new order. Screenshots: `chatgpt.png`, `chatgpt-2.png`,
  `chatgpt-3.png`, `chatgpt-4.png`.
  Rate-limit test: 19 `add_to_draft` calls succeeded, then call 20 was refused;
  the earlier `submit_draft` in the same minute was the 20th write in the
  window. ChatGPT displayed the tool error wrapped in its
  `INVALID_ARGUMENT ... Error calling MCP tool: [TextContent(...` envelope, and
  on a follow-up quoted the full server message:
  `Write rate limit reached: at most 20 write-tool calls per user per minute. Try again in 9 seconds. Read-only tools still work.`
  Read-only `view_draft` still worked and showed 19 Rate Test lines.
  Screenshots: `chatgpt-5.png`, `chatgpt-6.png`, `chatgpt-7.png`,
  `chatgpt-8.png`.
- **Client support note:** Durable Object state and the draft tools worked in
  both clients. ChatGPT wraps a tool's `isError` result in its MCP error
  envelope rather than showing the server text directly; the model can still
  read and quote the underlying message.

## Tenant isolation

- The Durable Object id is computed only from the verified tenant context:
  `env.USER_STATE.idFromName(tenantObjectName(tenant))`, where
  `tenantObjectName` builds `org:<orgId>:user:<userId>`. No tool, resource or
  prompt accepts a company or user ID as input.
- The same user signed into two companies gets two different objects, so a
  draft and rate-limit count in one company cannot leak into or affect another.
  Different users in the same company also get separate objects.
- Draft submission creates the real order through the existing tenant helper
  and Neon row-level security, not by writing SQL from the Durable Object.
- `test/user-state.test.ts` proves the same user id in two companies gets two
  objects and one company cannot see the other company's draft.
- `test/tenant-isolation.test.ts` passes 15/15, and the tenant test suite is
  unchanged apart from the expected tool list in `test/server.test.ts`.

## Progress against Step 11 requirements

- [ ] Your fork is synced with the bootcamp repo
- [ ] All code for this step is in `step-11-durable-objects/` and pushed to your fork
- [x] No secrets are committed (`.dev.vars.example` only)
- [x] The server is deployed to your own Cloudflare account and the `/mcp` URL works
- [x] Tenant isolation: every Durable Object is named from the company and user
      (`org:<orgId>:user:<userId>`), never from tool input, and the cross-tenant
      suite passes
- [x] It works in claude.ai or Claude Desktop (`claude.png` to `claude-7.png`)
- [x] It works in ChatGPT (custom MCP server) (`chatgpt.png` to `chatgpt-8.png`)
- [x] Screenshots are committed in this step's folder as `claude.png` and
      `chatgpt.png` (plus extra numbered files), showing a draft order built
      over several messages and submitted, plus the rate-limit error, in both
      clients
- [x] NOTES.md starts with this step's live `/mcp` URL
- [x] Reflection: the three lines under `## Reflection` are written in the
      learner's own words
- [ ] Tagged `step-11-done` and pushed in GitHub Desktop
- [ ] Submitted once through the bootcamp form, or updated the response, with
      the fork URL, last step completed (Step 11) and live server URL

## My decisions

- Put draft orders and rate-limit counters in one `UserState` Durable Object per
  company-and-user rather than in KV or Worker memory, because exact state and
  simultaneous writes need one strongly consistent object with transactions.
- Use `ctx.storage.transaction` for draft changes and rate-limit counting so
  two simultaneous calls cannot overwrite a draft or both slip past the limit.
- Store the object's state in SQLite-backed Durable Object storage with a
  24-hour alarm, so drafts survive restarts and clear themselves when abandoned.
- Keep `add_to_draft` permissive about product names and validate against the
  catalogue in `submit_draft` through existing `createOrder`; a failed submit
  keeps the draft for correction.
- Clear the draft after a successful submit using its recorded `version`, so a
  newer line added during submit is not lost.
- Count draft writes (`add_to_draft`, `clear_draft`, `submit_draft`), order
  creation and other existing write tools against the same 20-call-per-minute
  limit, with read-only tools always allowed.
- Use ChatGPT company B (enterprise) as `mehdinathani2` and Claude company A
  (shared) as `mehdinathani1`, matching the client setup from earlier steps.

## Practice

Practice: skipped (hackathon route; practice questions are not graded)

## Reflection

- What I learned: how to create Durable Objects to store and transit data, and how to use different accounts in ChatGPT and Claude.
- What was hard, and how I got past it: managing multiple accounts in ChatGPT was hard; I got past it by reconnecting the right account and company.
- What I will learn next on my own: maybe data encryption.
