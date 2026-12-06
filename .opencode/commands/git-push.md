---
description: Push already-committed work to your own fork (never commits, never force-pushes)
---

This command is an explicit override the learner requested. The bootcamp's normal route is GitHub Desktop. This command may push **only to the learner's own fork `origin`**, **only after a typed confirmation**, and **never commits**.

## Hard rules

- NEVER run `git add`, `git commit`, `git tag`, `git commit --amend`, `git rebase`, `git reset`, or any `--force` / `--force-with-lease` push.
- NEVER push to `panaversity/learn-mcp` or any remote other than `origin`.
- NEVER print secret values. Report file names only.

## Steps — stop at the first failure

1. **Repo root.** `git rev-parse --show-toplevel` must be the `learn-mcp` folder. If not, stop.
2. **Clean tree.** Run `git status --porcelain`. If anything is listed, STOP and say: “You have uncommitted changes. Commit them yourself in GitHub Desktop first; `/git-push` never commits.”
3. **Branch.** `git branch --show-current` must be `main`. If not, ask before doing anything else.
4. **Remote is the fork.** `git remote get-url origin` must contain the learner's GitHub username and must NOT contain `panaversity`. If it points at the bootcamp repo, STOP.
5. **Sync first.** Run `git fetch origin`, then show `git status -sb`. If `HEAD` is behind `origin/main`, STOP and say: “Pull first (GitHub Desktop → Fetch origin → Pull origin). No output blocks a push.”
6. **Secret scan.** Run `git diff origin/main..HEAD --name-only`. If any path matches `.dev.vars`, `.env`, `*.pem`, `id_rsa*` or `*.key`, STOP and name the file. Then scan the added lines for `sk-`, `sk_test_`, `postgres://`, `neon.tech`, `BETTER_AUTH_SECRET` and `-----BEGIN`. If found, STOP and name only the file and line — never the value.
7. **Show the payload.** Report the number of commits, their subjects (`git log origin/main..HEAD --oneline`) and the changed files. Then ask exactly: `Type PUSH to send N commit(s) to <origin URL> main.` Proceed only on the literal word `PUSH`.
8. **Push.** Run `git push origin main`. No force flags. If it fails, show the exact error and stop.
9. **Optional tag.** If `$ARGUMENTS` names an existing local tag (`git tag -l "<argument>"`), push it with `git push origin <tag>`. If it does not exist, say so — do not create it.
10. **Record it.** Add one line under today's entry in the current step's `NOTES.md` `## Session log` (create the entry if none exists): `- Pushed: <short-hash> <subject>`. Show the diff.
11. **Report.** Branch, remote, commit hash, tag if pushed, and: “Review the commit on GitHub.”

Do nothing else.
