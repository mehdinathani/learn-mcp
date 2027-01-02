# Lesson progress

- Step: Step 13: Durable Jobs with Cloudflare Workflows.
- Completed: Steps 00-12. Step 12 committed as `0c10533`, tagged `step-12-done`, pushed, and submitted. Live at https://learn-mcp-step-12.mehdi-stockroom.workers.dev/mcp.
- Last finished in Step 13: report Workflow `generate_sales_report` and tools `start_sales_report` / `get_report_status` / `approve_report` implemented; migration `0013_reports.sql` applied to both Neon databases; typecheck passes; all 13 test files pass; deployed at https://learn-mcp-step-13.mehdinathani2.workers.dev/mcp; verified in Claude and ChatGPT with screenshots saved; `NOTES.md` written.
- Next: review the Step 13 submission checklist, then learner commits, tags `step-13-done`, pushes, and submits at https://forms.gle/u1m8F7UjDJxk3J9M6. Start Step 14 in a new session afterwards.
- Local setup notes (read before running cloud commands): `LEARNER-NOTES.md`.
- Ideas to check again: Workflows = one durable job with ordered saved steps; Queue = many independent pieces; step.do results saved so a finished step isn't rerun; at-least-once retries make steps idempotent; tenant envelope carries orgId/userId/requestId; authority re-checked before consequential actions.
- Learner preference: always include the submission form link https://forms.gle/u1m8F7UjDJxk3J9M6 whenever submission is mentioned.
