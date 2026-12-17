---
name: pr-description
description: Write or rewrite a pull request title and description in Morley's style - a plain-language title, a first sentence stating the effect, short bullets, evidence as numbers, no headings, screenshots or video for UI, and QA testing steps. Use whenever you create a PR (`gh pr create`), edit a PR's title or body, or are asked to draft, shorten, or fix a PR description.
---

# PR descriptions

Write for a reviewer who has not seen the conversation or the code. Say what changes for users and why, give the evidence, then stop. Most descriptions are 2-6 lines, plus screenshots and `To test:` steps. Go longer only when the PR is driven by an eval or production data and the numbers are the argument.

Before writing, read the diff (`git diff $(git merge-base HEAD origin/main)...HEAD`) and the PR's live text if it exists. When editing, keep what the author wrote unless asked to change it.

After `gh pr create` or `gh pr edit`, read the body back with `gh pr view <n> --json body` and check that the new content is there before saying it is. A failed step earlier in a chained command can post a stale body.

## Title

- Name the observable change in plain words, as an imperative or present-tense sentence: "Hide the door access log without settings access", "Send new staff to sign-in before the payroll dashboard", "Flag \"not verified on Google\" as robocall spam".
- Prefix the area only when it's a tool or product line people filter by: `Camber Bench: ...`, `CRM: ...`.
- No Linear ticket IDs in the title; put `Fixes ENG-1234` or the Linear link in the body.
- No `feat:`/`fix:` prefixes, no trailing period.
- In a stack, every PR shares the stack's feature prefix plus a short noun phrase for its piece (`Camber SMS: Settings`). Read the live titles of the other PRs first and reuse their prefix exactly.

## Body

1. **First sentence: the effect.** Either the new behavior ("Editing a lesson activity now suggests milestones automatically, the same way creating one does.") or the problem a user hit ("Admins without billing access saw the Manage Subscription tab, so it opened a 404.").
2. **For a bug: problem, then fix, as two short paragraphs.** The problem says who saw what and why. The fix says what the code does now, and points at the precedent it matches ("the same permission as the route", "the same check #8927 added for guardians").
3. **Several changes: short bullets**, one change per bullet, no headings above them. A bullet can be a fragment.
4. **Evidence as numbers, with the source.** Production counts ("18 of 59 calls (31%)", "7 clicks in the [PostHog alert](...) this week"), latency (p50/p95), cost, and bench scores as `passed/total` with whether the difference is significant. Paired numbers must be comparable: same units, before → after, or a two-column table.
5. **Tables only** for before/after metrics or a problem → fix mapping with several rows.
6. **Plain-text lead-ins instead of headings** when a section is needed: `To test:`, `TODO before merge:` (with `- [ ]`), `Follow-up, not in this PR:`, `Still shown:`. Never `##` headings, and no "Summary" or "Test plan" sections.
7. **Last, in this order, each only when it applies:**
   - The known gap or caveat, said plainly in one line ("Not yet verified in a browser against a live model.", "Leaving that page vulnerable for now, [to be fixed later](...)").
   - Anything an engineer must do before merging.
   - `To test:` steps (see QA testing below).
   - `Fixes ENG-1234` or the Linear link.

## Wording

- Name behavior, not internals. A reader who has never seen the code should follow it. Put code names (functions, events, endpoints, flags) in backticks when a reviewer needs them.
- Present tense for the new code ("The tab now requires..."); past tense only for what users saw before.
- Refer to related PRs by number (`Builds on #9055`, `the #8980 setup`).
- No hedging unless the uncertainty is real, then say what it is ("This seems to be a race condition that is hard to reproduce locally; we'll know it works if this drops from the alert").
- Don't restate the diff file by file, list tests that pass, or explain a rename the new name already explains. Mention test counts only when the tests are the point.
- Describe only what changed. Delete any clause about code or behavior the diff didn't touch ("and only X otherwise", "everything else stays the same"); it reads as a hidden corner case.
- No "Prod risk" line or section. State the facts a reviewer needs (reads, caps, timings) plainly, and give the risk judgment to Morley in chat.
- No Claude or Codex attribution, no Co-Authored-By. Leave the Cursor Bugbot summary alone; the bot writes it.

## Screenshots and video

Every PR that adds or changes UI shows it in the description: screenshots for a static change, a short GIF or video for a flow, animation or interaction. Take them from the preview or the warm stack and host them as `ui-design-check` section 4 says (table with a header row, `<img width="480">`, branch `mz-assets/pr-evidence`). Never invent an image link. If you can't capture the UI, say so in the reply to Morley and open the PR without it rather than leaving a placeholder.

## QA testing

Before opening a PR, decide how a QA tester who has never seen the code will verify it, and write that as `To test:` in the body:

- A starting state the tester can reach on the preview or staging: the exact sign-in account, the school to load, and any data they need first. The account must be able to see that school; check this against the seed data (`packages/backend/src/scripts/seedLocal.ts`, `packages/e2e/web/support/accounts.ts`) or staging, never assume it. Steps that sign in as a demo account and then upload to a school that account can't open are broken steps.
- How to sign in, not just which account. Support-only pages (CRM bulk lead upload, template import) need Google sign-in with the tester's own @tryplayground.com account, because the backend's `verifySupportAccount` requires a support SSO session; say so, and say not to use the demo password logins from `packages/e2e/web/support/accounts.ts`, which pass the web gate and then fail.
- The school by display name and id together ("Happy Hands Preschool (`DEMO_SCHOOL`)"), and a direct path to paste after the preview URL (`/crm/<crmConfigId>/bulk-leads-upload`) instead of relying on the school switcher. Link the preview URL from the PR's preview comment.
- Numbered steps from that state, each ending in the expected result: where to click, what to enter, and what the tester should see (counts, row-by-row outcomes).
- Any setup the steps need: a school setting to turn on, a role, seed data. Attach artifacts the tester would otherwise have to build, such as a sample CSV for an import, hosted on `mz-assets/pr-evidence` next to the screenshots and linked from the step that uses it.
- For backend-only or hard-to-reach changes, give the closest thing a tester can check (an API call, a report, a log line) or say in one line why it can't be tested by hand and what covers it instead (unit tests, a backfill dry run). A change that is hard to test never blocks the PR; a PR with no thought about testing does.

## Examples

Bug fix:

```
Staff who can read custom reports but not write them saw Create and Edit, which open the report builder they cannot access, so they saw a 404.

Create, row Edit/Delete, and the details page Edit button now require the same permission as the builder route.
```

Several changes:

```
Lead extraction no longer fills fields the caller never stated with placeholders such as "Not provided", 0, or false.

- The prompt tells the model to use null for empty fields, and the schema only accepts null as an empty value
- Calls where nobody spoke skip extraction
- Phone values with fewer than 7 digits are dropped, so voicemail greetings don't save "calling" or "number" as a phone

Camber Bench gets 8 lead extraction cases from voicemail greetings and real calls. Main's model output had 12 placeholders and this branch had none; the drop checks already kept them out of the CRM, so the bench score is unchanged (474/475 → 475/475).
```

Data-driven change:

```
Voice agents are still exhibiting problems when no transfer destinations exist (production, last 14 days):

- In 18 of 59 calls (31%) to agents with no transfer rules, the agent said it was checking for a transfer, then said it couldn't transfer.
- In 35 of the 43 calls where the caller asked for a person, the agent's first check of transfer destinations came in its reply to that request.

To fix the variability:
- Tell the model on call start whether any transfer destinations exist
- Update the prompt to refer to this

TODO before merge:
- [ ] `recomposeAgentPrompts` before running
```
