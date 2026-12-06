---
description: Sync your fork's main with panaversity/learn-mcp (merge only, no force)
---

Safely bring upstream changes from the bootcamp repo into the learner's fork. **Merge only. Never rebase, reset, amend or force-push. Never resolve conflicts automatically.**

## Hard rules

- Work only on `main`, with remotes `origin` (the learner's fork) and `upstream` (the bootcamp).
- Never run `git rebase`, `git reset`, `git commit --amend`, or any `--force` / `--force-with-lease`.
- A merge that is needed may create a **merge commit** — that is the only commit this command may create. It never commits the learner's uncommitted work.
- Never touch `.dev.vars`, keys or secrets. Report file names only.

## Steps — stop at the first failure

1. **Repo root.** `git rev-parse --show-toplevel` must be the `learn-mcp` folder. If not, stop.
2. **Branch.** `git branch --show-current` must be `main`. If not, stop.
3. **Clean tree.** Run `git status --porcelain`. If anything is listed, STOP: “You have uncommitted changes. Commit them in GitHub Desktop first, then run `/sync-fork` again.”
4. **Check `upstream`.** Run `git remote get-url upstream`.
   - If it is missing, show `git remote add upstream https://github.com/panaversity/learn-mcp.git` and ask the learner to type `ADD`. Only then run it.
   - If it exists but does not point at `https://github.com/panaversity/learn-mcp.git`, STOP and show the URL.
5. **Fetch.** Run `git fetch upstream --tags`. Do not push upstream tags.
6. **Measure.** Run `git rev-list --left-right --count main...upstream/main`. The first number is commits only in your `main` (ahead), the second is commits only in `upstream/main` (behind).
   - If **behind = 0**: report “Already up to date with upstream” and stop.
   - If **ahead = 0**: continue to a fast-forward.
   - If **ahead > 0**: explain that a fast-forward is impossible because your fork has its own commits. Ask the learner to type `MERGE` before continuing.
7. **Merge.**
   - ahead = 0: `git merge --ff-only upstream/main`
   - ahead > 0: `git merge upstream/main --no-edit`
8. **Conflicts.** If the merge stops with conflicts, STOP. List the files (`git diff --name-only --diff-filter=U`) and say: “Resolve these in GitHub Desktop (or run `git merge --abort` to undo). I will not resolve them.” Do not continue.
9. **Show the result.** Report how many upstream commits came in, show `git log --oneline -10`, and `git diff --stat ORIG_HEAD..HEAD`. If `package-lock.json` changed, remind the learner to run `npm install` in the affected step folder.
10. **Push — confirmation required.** Show `git status -sb`, then ask exactly: `Type SYNC to push main to <origin URL>.` Proceed only on the literal word `SYNC`. Then run `git push origin main`. No force flags. If it fails, show the exact error and stop.
11. **Record it.** If a step folder has a `NOTES.md`, add one line under today's entry in its `## Session log` (create the entry if none): `- Synced fork: pulled <n> upstream commit(s)`. Show the diff.
12. **Report.** New HEAD, how many commits were pulled, whether anything was pushed, and: “Review your fork on GitHub.”

Do nothing else.
