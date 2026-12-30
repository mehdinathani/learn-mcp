# Lesson progress

- Step: Step 11: Per-User State with Durable Objects (ready to commit).
- Completed: Steps 00-10. Step 10 committed as `1c931ec`, tagged `step-10-done`, pushed.
- Step 11 deployed live at https://learn-mcp-step-11.mehdi-stockroom.workers.dev/mcp; `/mcp` 401 + metadata 200; DO namespace `learn-mcp-step-11_UserState` (`c60607d69e37411ca01931e09fc88e02`, SQLite). Step 11 built and verified: copied Step 10 with own D1/KV/Neon branches/Hyperdrive configs; added `UserState` DO with SQLite storage, `tenantObjectName` naming, transactional rate limit and 24h draft alarm; added `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`; rate limit on every write tool.
- Verified: `npm run typecheck` passes; `npm test` passed 11 files / 75 tests on final run; Claude and ChatGPT draft flows, submission and rate-limit tests passed with screenshots `claude.png`-`claude-7.png` and `chatgpt.png`-`chatgpt-8.png`; `NOTES.md` written with learner reflection; Talk-it-through completed.
- Next: learner commits in GitHub Desktop, tags `step-11-done`, pushes fork, submits/updates form; then start Step 12 in a new session and say hello.
- Uncommitted: Step 11 folder and `LESSON-PROGRESS.md` (goes with the Step 11 commit).
- Open items from earlier steps: Step 08 defence video and practice questions skipped (hackathon route). Step 09/10 practice skipped.
- Ideas to check again: Durable Objects for exact per-key state (drafts, rate limits), one named object per key, storage strongly consistent; Neon for business records; KV for slightly stale data; object name from verified company+user via `tenantObjectName`, never tool input; `exports.durableObject({ storage: "sqlite" })`; alarms wake idle objects.
- Learner preference: always include the submission form link https://forms.gle/u1m8F7UjDJxk3J9M6 whenever submission is mentioned.
