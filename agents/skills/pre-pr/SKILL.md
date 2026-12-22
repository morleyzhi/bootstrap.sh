---
name: pre-pr
description: Gate that runs before opening any pull request. Counts non-test lines added on the current branch vs main; if over 100, spawns a fresh context-free reviewer to look for simplifications, and stops to ask the user before creating the PR when the reviewer finds savings of 10% or more of the changed lines. Use whenever you are about to run `gh pr create` or the user asks to open, make, or create a PR.
---

# Pre-PR simplification gate

Run this before every `gh pr create`. Do not open the PR until the gate passes or the user tells you to proceed.

## 1. Count the diff

Run once from the repo root. Use the same base and head for the whole gate. Stop on a Git error. A changed diff needs a new count.

```sh
set -eo pipefail
branch=$(git branch --show-current)
head=$(git rev-parse HEAD)
base=$(git merge-base "$head" origin/main)
printf 'root=%s branch=%s base=%s head=%s\n' "$PWD" "$branch" "$base" "$head"
git diff --numstat "$base"..."$head" -- . \
  ':!yarn.lock' ':!*.lock' ':!*.snap' ':!*.min.*' \
  ':!*.test.*' ':!*.spec.*' ':(exclude,glob)**/__tests__/**' ':(exclude,glob)**/__mocks__/**' ':(exclude,glob)**/test/**' ':(exclude,glob)**/tests/**' ':(exclude,glob)**/e2e/**' \
  ':(exclude,glob)**/__fixtures__/**' ':(exclude,glob)**/fixtures/**' ':!*.fixture.*' ':!*.mock.*' \
  | awk '{a+=$1; d+=$2; rows=rows $0 ORS}
         END {if (a>300) printf "%s", rows
              print "added=" a+0 " deleted=" d+0 " changed=" a+d " net=" a-d}'
```

Binary files count as zero. Exclude any remaining tests, fixtures and mocks from the count. Use the ticket and branch work you know to check for unrequested flags, gates or config. Inspect the relevant additions if unsure.

- For `added > 300` or any unrequested flag, gate or config, list LOC per piece in your reply, justify each against the ticket and cut what it doesn't need. Do this even with zero reviewer savings. Recount after cuts.
- For `added ≤ 100`, go to step 5.
- For `added > 100`, continue to step 2. Let the reviewer read the full diff. Use the counts and the cited lines for the parent’s checks. Read more code whenever a check needs it.

## 2. Spawn a fresh reviewer

Pass the branch, root and two commit IDs from step 1. A missing or incomplete review blocks the gate. The reviewer must have no memory of this conversation. Give it only the brief below, with the placeholders filled in. It is read-only and must not edit files.

Tool mapping:

- Claude Code: `Agent` tool, `subagent_type: general-purpose`. Never `fork`; a fork inherits your context.
- Codex: `spawn_agent` with `fork_turns="none"` and the brief as the whole prompt.
- Cursor: launch a sub-agent with the brief as the whole prompt. If no sub-agent runner is available, run `cursor agent -p "<brief>"` from the repo root.

Reviewer brief:

```
You are reviewing branch <BRANCH> in the git repo at <REPO_ROOT> for simplification only. You have no other context; do not ask questions.

Read the repo conventions (root AGENTS.md or CLAUDE.md) and the full non-test diff in one call.
  git diff <BASE>...<HEAD> -- . ':!*.test.*' ':!*.spec.*' ':(exclude,glob)**/__tests__/**' ':(exclude,glob)**/__mocks__/**' ':(exclude,glob)**/test/**' ':(exclude,glob)**/tests/**' ':(exclude,glob)**/e2e/**'
Group searches for existing helpers by symbol. Read each ambiguous changed file whole at <HEAD>. Combine independent reads. If a command fails or truncates the diff, recover the missing sections before reporting.

Find changes that make the diff smaller while preserving every observable behavior:
- Duplicated logic that an existing helper, hook, or util in the repo already provides. Name the existing symbol and file.
- New abstractions used once, wrappers that only forward arguments, dead branches, unused params or types.
- Two or more near-identical blocks that collapse into one.
- Comments, docstrings, or logging the repo conventions forbid.
Do not report: formatting, naming, style preferences, or anything that changes behavior, API shape, or test coverage.

For each finding estimate net lines saved: lines removed from the diff minus lines added to implement the fix. Be conservative; if unsure, round down.

Reply with exactly this structure and nothing else:
TOTAL_SAVED=<integer>
FINDINGS:
- <file>:<line> — <one sentence: what to do> — saves ~<n> LOC
(at most 5 findings, largest savings first; write "FINDINGS: none" if there are none)
```

### Above 400 net lines: Neon reviews too

When `added - deleted` from step 1 is over 400, also run Neon's correctness and simplification review while the fresh reviewer runs:

```sh
~/.claude/jev/run.sh neon.mjs review --repo <checkout> --base origin/main --head HEAD --brief <file> -o <out>
```

Run it in the background (Codex: `sandbox_permissions=require_escalated`). The brief says what the change does and asks for correctness bugs and simplifications. If it fails on input size, scope it with `--file <path prefix>` to the changed source folders, leaving out large data files such as `en.json`. Verify each Neon finding in the code before acting on it. Add its verified line savings to `TOTAL_SAVED`, and fix its verified bugs before opening or readying the PR.

## 3. Decide

```
threshold = 0.10 * changed        (changed from step 1)
simplify = TOTAL_SAVED >= threshold
```

Check the largest finding yourself in under a minute using the cited lines and any referenced helper together. If it is wrong, drop it and recompute. Do not adjust its numbers upward.

## 4. If `simplify` is true, stop

Do not run `gh pr create`. Reply to the user with:

1. First line: `Pre-PR: reviewer found ~<TOTAL_SAVED> LOC of savings on <changed> changed lines (<pct>%). Simplify first, or open the PR as-is?`
2. The findings list from the reviewer, verbatim, at most 5 bullets.
3. Nothing else.

Wait for the answer. If the user says simplify, apply the findings, re-run this skill from step 1, then open the PR. If the user says open as-is, go to step 5.

## 5. Open the PR

Confirm HEAD and the merge base match step 1. Restart the gate on a changed diff. Follow repo rules for PRs. In this repo: draft (`gh pr create --draft`), title plus a plain description body, no headings. Add one line to your reply stating the gate result, for example `Pre-PR: 64 LOC added, under the 100 line threshold.` or `Pre-PR: 312 LOC added, reviewer found no savings above 10%.`
