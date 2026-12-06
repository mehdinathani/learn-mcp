---
description: Pause and record this session in the step's NOTES.md (no commit)
---

You are ending a work session for the CCDV-F bootcamp (repo `learn-mcp`). Record it so the next session can resume exactly here. This is the `/pr` (pause & record) routine.

**Never commit, tag or push. Never edit any `README.md`.** The learner commits in GitHub Desktop.

1. **Find the step folder.** If the current directory is inside `step-NN-<name>/`, use it. Otherwise use the step folder whose `NOTES.md` was modified most recently. If it is still ambiguous, ask one short question and stop.
2. **Read the step's `NOTES.md`.** If it is missing, create it with `# Step NN — Notes`, then `## What I built`, `## Session log`, `## Done by hand or skipped`, and `## Reflection` (three blank lines: learned / hard / next).
3. **Check what actually changed.** From the repo root, run read-only `git status --short` and `git diff --stat`. Never read or print `.dev.vars`, keys, tokens or connection strings.
4. **Write one new entry at the TOP of `## Session log`**, directly under the heading:

```markdown
### YYYY-MM-DD — <short title>
- Done:
- Failed (exact error): <or "nothing failed">
- Fixed / decided:
- Next session starts here: <one concrete next piece>
- Model used:
```

Use the conversation for **Done**, the diff for **what changed**, and the exact error text for **Failed**. If something is unknown, write `unknown — check` instead of inventing it. Keep each entry to 3–6 short bullets. Session note from the learner (may be empty): $ARGUMENTS

5. **If this session finished the step**, also: put the live `/mcp` URL at the top if one was deployed (never guess), add the practice-answers line only if the learner has it, and leave the three `## Reflection` lines for the learner to write in their own words.
6. **Show the exact added lines** (the `NOTES.md` diff), then end with:
   - “Review the diff, then commit it yourself in GitHub Desktop. I have not committed.”
   - The resume prompt: `Read NOTES.md in this step's folder before anything else. Tell me in three lines where we are and what the next piece is. Don't change any files yet.`

Do nothing else.
