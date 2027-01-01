# Lesson progress

- Step: Step 12: Background Work with Queues.
- Completed: Steps 00-11. Step 11 committed as `bb38d7b`, tagged `step-11-done`, pushed.
- Next: Step 12 finish checklist item 6 (authority at run time), commit, tag `step-12-done`, push, submit form https://forms.gle/u1m8F7UjDJxk3J9M6. Live at https://learn-mcp-step-12.mehdi-stockroom.workers.dev/mcp.
- Bookmark: Prompt 7 done: deployed and tested in Claude (5 rows -> 2 done, 3 failed, import `f2829759-0ea7-4b91-9235-478f6f5ea93f`) and ChatGPT (5 rows -> 2 done, 3 failed, import `b02aa36e-2ff8-48c7-b0bf-f2568f7c74cc`). Screenshots renamed to `claude.png`, `claude-2.png`, `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`. Queues both backlog 0. NOTES.md drafted (4 hours at home). Final full `npm test` passed 12/12 files, 84/84 tests. Fork synced; checklist items 1-5 and 7-11 checked; temp secrets file removed.
- Ideas to check again: producers send messages, consumer runs in queue() handler; at-least-once delivery means idempotent writes keyed by import ID + row number; DLQ stores messages that exhaust retries; tenant envelope carries orgId/userId/requestId and consumer re-checks membership/role; queue names include step number; one consumer per queue.
- Learner preference: always include the submission form link https://forms.gle/u1m8F7UjDJxk3J9M6 whenever submission is mentioned.



