# Step 04 — Notes

**Live /mcp:** https://learn-mcp-step-04.mehdi-stockroom.workers.dev/mcp

**Status:** deployed and connected in both clients — the step 04 copy is off Wrangler and on the Cloudflare CLI, its own KV namespace and D1 database exist, the sign-in code is written, typecheck passes and the tests pass (8/8). Live checks: `/mcp` answers 401 with resource metadata when unsigned, discovery JSON is correct, `/sign-in` is 200. Claude and ChatGPT both created and listed notes from the same company (`claude.png`, `chatgpt.png`).

## What I built

Sign-in for Stockroom's notes server: email and password, companies with roles, and the OAuth flow MCP clients use to connect.

- **Worker:** `learn-mcp-step-04`, `compatibility_date` `2026-12-10`, built with `cf` 1.0 and Cloudflare's Vite plugin (no `wrangler.jsonc`).
- **Resources:** its own KV namespace `learn-mcp-step-04-notes` for notes, and its own D1 database `learn-mcp-step-04-auth` for auth data only.
- **Auth:** `better-auth` 1.7.30 with `@better-auth/mcp` (the OAuth provider for MCP), `@better-auth/cimd` (client id metadata documents) and `jwt()` (the signing keys `requireMcpAuth` verifies), plus the organization plugin with two roles, `admin` and `member`.
- **Tenant:** every note key starts `org:<orgId>:user:<userId>:note:`, and the company comes from the verified token, never from a tool argument.

### How to run, test and deploy

```powershell
cd step-04-auth
npm install
npm run dev        # cf dev, http://localhost:5173/mcp
npm run typecheck  # cf workers types && tsc --noEmit
npm test           # vitest run, inside the Workers runtime
npm run deploy     # cf deploy
```

## Session log

### 2026-12-13 — Defence recorded and uploaded unlisted
- Done: rehearsed the defence from the cue card and recorded it in OBS with Display Capture and the microphone; created "Evening demo" during the take and listed it at the end, which is the KV lag working in our favour; uploaded it unlisted to YouTube at https://youtu.be/ESFlNXy7kbg and put that link in `## Done by hand or skipped`.
- Failed (exact error): nothing failed.
- Fixed / decided: the recording is under five minutes and unlisted, not private, so a grader can open it without signing in. The defence is done, so the tag is the only thing between this step and the form.
- Next session starts here: in GitHub Desktop, tag commit `d17b593` as `step-04-done` and push, then submit the form with the fork URL, step 04 and the live `/mcp` URL.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-13 — Clean ChatGPT screenshot, step 04 committed; step 05 prepared
- Done: retook `chatgpt.png` after the 60-second KV wait (3 notes, "Defence demo" first, dated 13 Dec), replacing the stale one that showed the model unable to explain the missing note; committed and pushed `step-04: add Better Auth sign-in with companies and roles` (`d17b593`); synced the fork to upstream `923eb7d` (README only, no step files touched) and it is 5 commits behind upstream again, including the hackathon deadline moving to 17 January 2027; read step 05's README and its seven build prompts.
- Failed (exact error): nothing failed. `curl.exe -i -X POST .../mcp` returned the expected 401 with `WWW-Authenticate`, and OBS recorded both windows with the microphone.
- Fixed / decided: the defence video is deferred to the evening (learner unwell), so the tag waits; `step-04-done` must go on `d17b593`, not on the merge commit above it. Step 05's test database is still an open choice: a Neon test branch (recommended) or local Postgres.
- Next session starts here: record the five-minute defence from `## Defence script`, upload it unlisted, paste the link into `NOTES.md`, then tag `d17b593` as `step-04-done`, push, and submit the form.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-13 — ChatGPT's missing sign-in and the "cached" note explained; defence script and Reflection written
- Done: answered two confusions without changing code. (1) ChatGPT not asking for a sign-in is expected: every `POST /mcp` goes through `requireMcpAuth`, so no tool runs unsigned; ChatGPT had already consented on an earlier attempt and keeps the token per connector, while an unsigned call still gets a 401. (2) The note that "saved but did not show" was not a browser cache: Workers KV's `list()` lags a write by up to about a minute, the key was present in `cf kv keys list`, and the next `list_notes` returned it. Wrote `## Defence script` (timed, with what to show on screen) and filled Reflection lines 2 and 3 for the learner to reword into their own voice.
- Failed (exact error): nothing failed; no code, schema or deploy changed this stretch.
- Fixed / decided: both symptoms were already-correct behaviour, so the fix is in the notes and the demo, not the server. The stale `chatgpt.png` (it shows the model saying it could not confirm why the note was missing) is to be retaken as evidence rather than the code being changed.
- Next session starts here: record the defence video and add its link, retake `chatgpt.png` with create → list in one run after the lag clears, then commit, tag `step-04-done`, push, and submit the form.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-12 — ChatGPT connected on step 04; notes and examples tidied
- Done: found ChatGPT was talking to the old **step 03** connector (its "Second note" landed in `learn-mcp-step-03-notes`, next to "Supplier call"); switched the chat to `https://learn-mcp-step-04.mehdi-stockroom.workers.dev/mcp`, after which `list_notes` returned the company's notes; saved `step-04-auth/chatgpt.png`. Added `.dev.vars.example` (placeholders only), refreshed the Status line and `## Done by hand or skipped`, deleted the stray step-03 key `note:7dba0354-…`, and wrote the first Reflection line.
- Failed (exact error): nothing failed this stretch. The apparent "Second note not returned by the list" was Workers KV list eventual consistency (up to about a minute): the key appeared in `cf kv keys list` and the next `list_notes` showed 2.
- Fixed / decided: not a code bug — the fix was choosing the right connector. Step 03's namespace is back to its single original note ("Supplier call").
- Next session starts here: Reflection line 2 ("what was hard and how you got past it"), then line 3; the defence video and its link; commit, tag `step-04-done`, push; then the submission form.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-12 — Connected in Claude; tenant-scoped note verified
- Done: connected `https://learn-mcp-step-04.mehdi-stockroom.workers.dev/mcp` in Claude as a custom connector (OAuth through the CIMD client `https://claude.ai/oauth/mcp-oauth-client-metadata`); created the account `mehdinathani1@gmail.com` with its own company and admin membership; consented to `openid profile email offline_access`; asked Claude to create and list a note and it ran `create_note` then `list_notes`; screenshot saved as `step-04-auth/claude.png`.
- Failed (exact error): nothing failed in this stretch.
- Fixed / decided: verified in the data, not the UI — D1 has 1 user, 1 company, 1 membership, 1 consent, and KV holds `org:6568b146-…:user:Yk40NN…:note:735a37eb-…`, so the company and user came from the token. `oauthAccessToken` counting 0 is expected: this server issues signed JWT access tokens verified through JWKS, not stored rows.
- Next session starts here: connect the same `/mcp` URL in ChatGPT (developer mode, OAuth, same account), run the same create-then-list prompt, and save `step-04-auth/chatgpt.png`.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-12 — Sign-up page fixed (missing `name`), redeployed
- Failed (exact error, live): the OAuth sign-in page's **Create account** button posted only `email`, `password` and `oauth_query`, so Better Auth answered `{"message":"[body.name] Invalid input: expected string, received undefined","code":"VALIDATION_ERROR"}`; pressing **Sign in** first gave `{"message":"Invalid email or password","code":"INVALID_EMAIL_OR_PASSWORD"}`, which reads like an email problem but only means no account exists yet.
- Fixed: `src/pages.ts` `submit(path, extra)` now merges extra fields, and the Create account button sends `name` (the email's local part). Verified live: sign-up returns `200`; the probe account was deleted and the D1 is back to 0 users, 0 companies, 0 members.
- Tested: `npm run typecheck` exit 0; `npm test` 8/8; redeployed.
- Next session starts here: on the sign-in page press **Create account** (password of 8+ characters), then Allow on consent.

### 2026-12-12 — Deployed to Cloudflare
- Done: applied `migrations/0001_auth.sql` to the remote D1 `learn-mcp-step-04-auth` (was 0 tables), then `cf deploy --secrets-file .env.deploy` twice: the first deploy needed a secrets file because the Worker did not exist yet, and used a placeholder `BETTER_AUTH_URL`; the second carried the real URL. Live: `https://learn-mcp-step-04.mehdi-stockroom.workers.dev`.
- Verified: unsigned `POST /mcp` answers `401` with `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp"`; that discovery document lists the live `/mcp` resource and `/api/auth`; `GET /sign-in` is `200`.
- Decided: `BETTER_AUTH_SECRET` was generated on this machine into `.env.deploy` (git-ignored) and never printed; it was not typed into a chat. Rotate it before real use if that matters to you.
- Next session starts here: connect `https://learn-mcp-step-04.mehdi-stockroom.workers.dev/mcp` as a custom connector in Claude (sign in, approve consent) and in ChatGPT, then screenshots, defence and tag.

### 2026-12-12 — Company claim in real OAuth tokens; tests green again (8/8)
- Done: `src/auth-options.ts` passes `customAccessTokenClaims` through `mcp({ ... })`, so a real client's access token carries `org` (from the consent's reference id, the session's active company); added `test/oauth-flow.test.ts`, which walks the real flow (PKCE, authorize, consent, code exchange) and asserts `sub`/`org` in the token plus a successful `tools/list` on `/mcp` with it.
- Failed (exact error): `D1_ERROR: UNIQUE constraint failed: oauthResource.identifier: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)` — the `mcp()` plugin already seeds the `oauthResource` row from its `resource` option, so the test's own insert collided.
- Failed (exact error): `D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)` — `oauthClientResource.resourceId` references `oauthResource.identifier`, not `oauthResource.id`, so the client link must be bound to the `/mcp` URL itself.
- Fixed / decided: the test looks the seeded resource up and inserts it only if seeding has not run, and links the client with `INSERT OR IGNORE` on the identifier. No `src/` change was needed for either bug.
- Tested: `npm run typecheck` exit 0; `npm test` 8/8 (2 files). No commit, no deploy.
- Next session starts here: deploy — apply `migrations/0001_auth.sql` to the remote D1, set `BETTER_AUTH_URL` and `BETTER_AUTH_SECRET` with `cf workers secrets update` in the learner's own terminal, `cf deploy`, then connect `/mcp` in Claude and ChatGPT.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-11 — Step 04 typecheck and tests pass
- Done: fixed `src/pages.ts` (secret from `auth.$context`; `OAuthClient` fields `client_name`, `client_uri`, `redirect_uris`) and the `src/index.ts` `fetch(request, _env, _ctx)` signature; rewrote `test/server.test.ts` to sign in for real (apply `migrations/0001_auth.sql`, sign up over HTTP, mint a token with Better Auth's `signJWT`); added `test/sql.d.ts`; `npm run typecheck` exit 0 and `npm test` 7/7. No commit, no deploy.
- Failed (exact error): `"alg" argument is required when "jwk.alg" is not present`; `JOSENotSupported: Unsupported "kty" (Key Type) Parameter value` (Better Auth stores the private key encrypted); `JWTClaimValidationFailed: unexpected "iss" claim value`; `/mcp` 400 `Unsupported protocol version…`, `missing the required per-request envelope key(s): _meta`, `the required Mcp-Method header is absent`; `test/server.test.ts(3,24): error TS2307: Cannot find module '../migrations/0001_auth.sql?raw'`.
- Fixed / decided: use `auth.api.signJWT` with `iss` = `auth.$context.baseURL` (`http://localhost:5173/api/auth`) and `aud` = `mcpResource()`; send `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` and the `params._meta` envelope; parse a JSON or SSE reply.
- Next session starts here: add `customAccessTokenClaims` through `mcp({ ... })` so real OAuth access tokens carry `org` (without it `resolveTenant` returns null and `/mcp` answers 403), then test and deploy.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-11 — Step 04 ported to `cf`; auth code written, typecheck failing
- Done: ran `cf migrate --dry-run` then `cf migrate` on the step 04 copy, finished the move by hand (scripts to `cf dev` / `cf build` / `cf deploy`, `vite.config.ts` with the Cloudflare plugin, `vitest.config.ts` to `cloudflareTest({ config: true })`, `wrangler` removed, `wrangler.jsonc` and `worker-configuration.d.ts` deleted); 7/7 tests, `tsc --noEmit` exit 0, `cf build` ok, `cf dev` served `/mcp` on `http://localhost:5173` (was 8787). Created KV `learn-mcp-step-04-notes` and D1 `learn-mcp-step-04-auth`, bound them as `NOTES` and `AUTH_DB`, and declared `BETTER_AUTH_URL` and `BETTER_AUTH_SECRET` as secrets so their types exist.
- Done: wrote `src/auth-options.ts` (shared plugin set), `src/auth.ts` (Worker bindings), `src/cimd-fetch.ts` (Workers-safe CIMD transport: HTTPS only, no redirects, private hosts refused), `src/orgs.ts` (personal company on first sign-in, membership re-check per request, admin-only member list), `src/pages.ts` (`/sign-in` and `/consent`), and rewrote `src/index.ts` to route `/api/auth/*` and `/.well-known/*` to Better Auth and protect `/mcp` with `requireMcpAuth`. Generated `migrations/0001_auth.sql` (73 lines) and applied it with `cf d1 migrations apply <ID> --local`.
- Failed (exact error): `Couldn't load your auth config in src/auth.ts. MCP resource must be an absolute URL` — `cloudflare:workers` `env` is a stub under the Better Auth CLI, so the URL read as a function. Then `d1 is not supported` / `sqlite is not supported` from `auth generate`, and `_kysely.LibsqlDialect is not a constructor` (it lives in `@libsql/kysely-libsql`, not `kysely`), and `Can't generate the schema to …/0001_auth.sql without --yes in non-interactive mode`.
- Failed (current, exact errors): `src/pages.ts(132,84): Argument of type 'string | SecretConfig' is not assignable to parameter of type 'string'`; `src/pages.ts(158,43): Property 'redirectUris' does not exist on type 'OAuthClient'`; `(164,26): Property 'name' does not exist`; `(166,46): Property 'uri' does not exist`; `test/server.test.ts(50,5): Expected 1 arguments, but got 3`.
- Fixed / decided: the CLI cannot reach D1, so `scripts/generate-auth-schema.ts` builds the same plugin set from `src/auth-options.ts` against in-memory SQLite and the CLI writes the SQL, which `cf d1 migrations apply` then applies to D1. The company claim will come from the OAuth option `customAccessTokenClaims` (the JWT plugin's `definePayload` only affects its own disabled `/token` route), and org/member rows should be written through `auth.$context` so Better Auth handles dates and ids the same way it does elsewhere. `.dev.vars` and `.env` hold the local URL and a generated secret; both are git-ignored and never printed.
- Next session starts here: fix the four `src/pages.ts` errors (pass `ctx.secret` to `verifyOAuthQueryParams`; `OAuthClient` fields are `client_name`, `client_uri`, `redirect_uris`) and the `src/index.ts` default export signature (accept `(request, env, ctx)`), then `npm run typecheck` and `npm test`.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

### 2026-12-11 — Typecheck and tests green

- Fixed: `src/pages.ts` now reads the secret from `auth.$context` and passes it to `verifyOAuthQueryParams`, and uses the `OAuthClient` field names `client_name`, `client_uri` and `redirect_uris`. `src/index.ts`'s default `fetch` accepts `(request, _env: Env, _ctx: ExecutionContext)`.
- Learned: with this SDK version, every POST to `/mcp` under 2026-07-28 must carry `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method: <method>`, and (for `tools/call`, `prompts/get`, `resources/read`) `Mcp-Name`. The body's `params._meta` must carry `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`. A single reply can come back as plain JSON, not only as an SSE `data:` line.
- Tests now sign in for real in `beforeAll`: apply `migrations/0001_auth.sql` to the test D1, sign up over `POST /api/auth/sign-up/email` (which also creates the personal company), read the company id from `member`, and ask Better Auth's own `signJWT` endpoint for a token with `iss` = `auth.$context.baseURL` (which is `http://localhost:5173/api/auth`), `aud` = `mcpResource()`, `sub`, `org`, `azp` and `scope`. The test helper sends it as `Authorization: Bearer …`. No JWT is hand-signed any more.
- Added `test/sql.d.ts` so TypeScript understands `import sql from "../migrations/0001_auth.sql?raw"`.
- `npm run typecheck` exit 0; `npm test` 7/7 passing.
- Found, not fixed yet: the OAuth provider signs access tokens for real clients, and it does not include our `org` claim; the JWT plugin's `definePayload` only affects its own disabled `/token` and the test-only `signJWT`. Without an `org` claim, `resolveTenant` returns null and `/mcp` answers 403. Next: pass `customAccessTokenClaims` through `mcp({ ... })`, or otherwise put the user's company in the access token.
- Model used: `deepseek-v4.1-flash-free` in OpenCode.

## Defence script

Up to five minutes, spoken in your own words rather than read out word for word. The screen cue says what to show at each point.

- **0:00–0:45 — What it is.** "This is Stockroom's notes server at step 04: a Cloudflare Worker with its own KV namespace for the notes and its own D1 database for sign-in data. Every request to `/mcp` needs a token, so an unsigned call is refused before any MCP code runs." *Show: an unsigned `POST /mcp` answering `401` with `WWW-Authenticate` pointing at the resource metadata.*
- **0:45–2:15 — One tool end to end: `create_note`, then `list_notes`.** "I ask Claude to save a note. It calls `create_note`, the title and text are checked against a Zod schema, and the note is written to KV under a key that starts with my company and my user. Then `list_notes` lists only keys with that exact prefix, so it can only return my notes." *Show: the tool card for both calls, then the note in the list.*
- **2:15–3:30 — One tenant-isolation decision.** "The company never comes from a tool argument: no tool here takes a company or user id at all. It comes from the verified access token, and `resolveTenant` re-reads my membership from D1 on every request, so a removed person's next call gets a 403 rather than a fresh token. Keys are `org:<orgId>:user:<userId>:note:<id>`, so a prefix list cannot cross companies. And the admin-only member list refuses with a plain answer, not an auth challenge, because granting a scope would not make a member an admin." *Show: `noteKey`/`notePrefix` and the 403 branch in `src/index.ts`.*
- **3:30–4:30 — One change I made.** "The OAuth provider signed access tokens without my `org` claim. The JWT plugin's `definePayload` only covered its own test route, so real clients got a token with no company and `/mcp` answered 403. I passed `customAccessTokenClaims` through `mcp()` so the consent's active company travels in the token, and added a test that walks the real PKCE, consent and code-exchange flow and asserts `sub` and `org` plus a successful `tools/list`." *Show: `src/auth-options.ts` and `test/oauth-flow.test.ts`.*
- **4:30–5:00 — What is next.** "Notes are in KV, where a list can lag a write by up to a minute, so step 05 moves them to Neon Postgres."

If you are asked why ChatGPT showed no sign-in prompt: it had already consented on an earlier attempt, and the client keeps the token per connector. Unsigned calls still get a 401.

## Done by hand or skipped

- Created the step's own KV namespace and D1 database with `cf` (agent ran, learner approved).
- Applied `migrations/0001_auth.sql` to the remote D1 and deployed with `cf deploy --secrets-file .env.deploy`; `.env.deploy` is git-ignored and holds `BETTER_AUTH_URL` and a generated `BETTER_AUTH_SECRET`.
- Local values live in `.dev.vars` / `.env`, git-ignored; `.dev.vars.example` holds placeholders only and is safe to commit.
- Connected `/mcp` in Claude and ChatGPT and saved `claude.png` and `chatgpt.png`.
- Project defence recorded in OBS and uploaded unlisted on YouTube: https://youtu.be/ESFlNXy7kbg (under five minutes; created "Evening demo" on camera and showed it in the list at the end).
- Still done by the learner: the `step-04-done` tag on commit `d17b593`, and the submission form.

## Reflection

- What I learned: how to add authentication to an MCP server.

- What was hard and how I got past it: the company was missing from real clients' access tokens, because the JWT plugin's `definePayload` only covered its own test route; I read the OAuth provider's options and passed `customAccessTokenClaims` through `mcp()` so the consent's company travels in the token. Around the same time a note I had just saved did not appear in the next list and I first blamed a browser cache; the real cause was Workers KV's list lagging a write by up to a minute, which I proved by finding the key with `cf kv keys list` and seeing it in the next `list_notes`.

- What I will learn next on my own: how Neon Postgres and row-level security work (step 05), because KV's delayed list showed why business records need a real database, and how Better Auth's organization plugin handles invitations and single sign-on.
