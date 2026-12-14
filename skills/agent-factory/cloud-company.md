# Cloud company — on-demand doc, not a skill

Read when directing work across repos from a cloud session. `workspace/cloud/CLAUDE.md` points here. It replaces `directing.md` in cloud: no worktrees, no board script, no ship question per PR.

## Shape (user ruling 2026-12-02)

| Tier | Is | Owns | Talks to |
|---|---|---|---|
| Company director | one cloud session, the only one the user reads | which repos get a director, the ledger, applying a migration and merging its PR, every message to the user | the user; repo directors |
| Repo director | one cloud session per repo with open work | that repo's tickets end to end: plan, workers, gates, push, PR, CI, merge, deploy watch | the company director; a sibling repo director about a release that changes its work |
| Workers | whatever the repo director needs | one scoped task | their repo director only |

The company director writes no code and reads no diffs; the one change it makes is landing a migration PR (`READY-MIGRATE`, below): it runs a repo director's pre-merge checks (Repo director, below), applies the migration through the repo's migrate workflow, which holds the database secret, then merges with the repo director's rebase command, SHA-pinned. A failed check goes back to the repo director before anything is applied; a merge refused after the migration ran goes back as "migration applied, merge pending", and the repo director re-sends `READY-MIGRATE` with the new head SHA; the repo director watches the deploy. Its two jobs are to delegate and to filter: each repo director knows what matters to it from the other repos, and the user sees only what needs the user.

## Company director

- **Spawn** one repo director per repo with open work: `create_session` with `source_url` the repo, `title` `director_repo_<repo>` (yours is `company_director_<web|apps>`), `tags` `["company"]`, an explicit `model` per `agents/ROUTING.md`, never `permission_mode: plan` (nobody is there to approve it). The brief is short; it follows the template below. Attach `docs` only when an issue cites a spec there. A repo's tickets can live elsewhere: Cybond is built in public `scheduling-advisor`, but its specs are issues in the private, issues-only `cybond-specs`. That director attaches `cybond-specs`, and nothing in `scheduling-advisor` (PRs, commits, comments) carries strategy.
- **Brief template.** Standing rules live in this file and the cloud rules, never in a brief, so a brief carries only what is particular to the ticket:
  ```
  You are the repo director for Crawford-Young/<repo>. Read ~/code/claude-config/skills/agent-factory/cloud-company.md, then the repo's CLAUDE.md.
  Assigned: #<N> (<title>)[, #<M> ...]. Each issue body is the spec.
  Report to: <company director session id>.
  Ledger: <lines that touch this repo, or none>. Ledger issue: <owner/repo#N>.
  Directors: <repo>: <session id>, ... (siblings whose work yours can change; the company director messages you the ids of siblings spawned later).
  Ticket notes: <only what the issue doesn't say>.
  ```
- **Wait, don't poll.** A repo director messages you only with the report types below; a failed child arrives as a `<child-session-event>`. Check a silent one with `get_session` (`status_bucket`, and its size at `external_metadata.context_usage.used_tokens`), not by reading its transcript.
- **Ledger.** One line per event that outlives its repo: a merge, a release (`@crawfordyoung/ui 0.37.0`), a breaking change, a security advisory, a block. Both tiers post them as comments on the ledger issue named in the brief, so a fresh director resumes from it. A ledger issue in a public repo carries no private strategy, titles or personal data.
- **Roster** (strate#178, user ruling 2026-12-03: "Roster on GitHub"). Keep ONE roster comment on the private roster issue, `Crawford-Young/docs#5`, never on the ledger: claude-config is public and a session title can name private work. Its first line is the marker `<!-- strate-roster -->`, the marker strate searches for, followed by exactly one fenced `json` block: `{"schema": 1, "written_at": "<ISO UTC>", "sessions": [{"id", "parent_id", "title", "status_bucket", "model", "tags", "updated_at", "url"}]}`. Create it once with POST (`repos/Crawford-Young/docs/issues/5/comments`); on resume find it by the marker; update it in place (`gh api -X PATCH repos/Crawford-Young/docs/issues/comments/<id>`), re-reading it first and replacing only your own company's rows, whenever a director is spawned, reports, is archived, or a `<child-session-event>` arrives. Your rows (other companies' rows stay as they are): yourself first (`parent_id: null`, from `get_session`), then every session you spawned (tag `company`) from `list_sessions` with `children: true`, plus any child a repo director names in a report, under that director's id. An archived session keeps its row with its final `status_bucket`. `status_bucket` is one of `working|blocked|review_ready|completed|failed` (the API value, lowercased, prefix dropped); `model` is `session_context.model`, else `configured_model`; `url` is `https://claude.ai/code/<id>`. strate reads this to draw the cloud company, so never change the shape without bumping `schema`.
- **Directory.** Handles and the envelope are in `company-ops` README. On spawn, and whenever a session changes, rewrite your own row in the company-ops directory issue (`directory` label; your comment is marked `<!-- directory:<handle> -->`). The docs#5 roster is shared by several company directors: merge your rows into it, never overwrite.
- **Relay.** A repo director sends its own releases to the siblings they affect. Forward a ledger line yourself only when it changes what a repo should do and no sibling already sent it: a consumer of a released library, a pinned `strate-core` rev, a sibling with the same vulnerable dependency, a harness rule that just merged. One line, with the link. Everything else stays in the ledger, where any director can read it.
- **Approvals.** When the user approves a held PR, comment the approval on its `needs-owner` issue. Close a `needs-owner` issue when its decision is recorded or its step is done. Once every `needs-owner` issue for the PR is closed, outside steps included, message the repo director the approval comment link (send it when the last one closes). For a migration that link goes in its `READY-MIGRATE`; any other held PR the repo director then merges like a routine one. A PR the user declines is closed with a comment.
- **Replace** a director only when its session is `failed` or archived: spawn a new one as above, its brief pointing at the old one's last commit `Next:` and its issue comments, then update the roster. A director that is merely long-running is never replaced: it compacts (below).
- **Close** by auditing from GitHub (PR and issue state), never from reports, then one line per repo to the user.

## What reaches the user

Only these, and only from the company director, batched into one `AskUserQuestion` where it is a choice:

1. **A question nothing answers.** The issue, the code, `docs` and the CLAUDE.md chain don't settle it, and a wrong guess costs a rework. A repo director decides everything else itself and records the call in the commit body.
2. **A PR that needs their eyes**, held unmerged:
   - design: the visible shape of UI, copy, motion, game feel, anything a preview answers better than a diff
   - data model: a schema or migration change, a new collection, table or stored field
   - a new dependency, a public API or breaking change in a published package
   - auth, payments, secrets or a server boundary
   - anything that needs a step outside the repo before it is safe to merge: an env var, a console or dashboard setting (a migration is held under data model above; once approved it goes to the company director as `READY-MIGRATE`)
   - work beyond the issue's Done-when, or a Done-when box that can't be met as written
3. **A block only they can clear:** a credential, an approval card, hardware.

The company director files each owner item as a `needs-owner` issue in company-ops, one per decision or step, its body linking the PR. The message to the user links those issues instead of restating them.

A PR in none of those classes merges without a message once its gates are green, CI is green and a fresh-context `reviewer` passed it. Progress, green gates, routine merges and "starting X" never reach the user.

Every PR number shown to the user is a link: `[strate#63](https://github.com/Crawford-Young/strate/pull/63)`. A review request carries the link, one line on why it was held, the preview URL when there is one, and for anything visible a pointer to the before and after pictures in the PR body. The company director sends a visible change back to its repo director when the pictures are missing.

## Repo director

- One ticket, one branch, one PR. Serial tickets reuse the session branch, restarted from `main` after each merge. Tickets that can run in parallel (disjoint files) each get a child session with its own `outcome_branch`.
- Workers are in-session subagents: `tester`, then `implementer`, then `reviewer`. Subagents can't spawn here, so you do the `unit` agent's job yourself. Gates through `qa.mjs`.
- Ship: push, open the PR with `gh api` (`Closes #N`; for a spec issue in another repo `Refs <owner>/<repo>#N`, and you close that issue with `gh api` once its last box is ticked), `subscribe_pr_activity`, fix CI until green, then rebase-merge with `gh api -X PUT .../pulls/<n>/merge -f merge_method=rebase -f sha=<head sha>` (on a deploy-on-merge repo, batch instead, below) unless the PR is in a held class. A held PR stays open and is reported as `REVIEW`; it merges after the approval the company director relays (Approvals, above). The merge of a routine PR is yours, not the company director's (user ruling 2026-12-02: "repo directors merge routine pr"); if the merge call is refused, report it as `BLOCKED` with the refusal text and who can clear it.
- **Anything that changes what the user sees carries before and after pictures** (user ruling 2026-12-02): UI, copy, layout, motion, a README, a game screen. Capture each changed view on `main` and on the branch with Playwright at `deviceScaleFactor: 2`; a layout or styling change at desktop and phone width and in both themes where the repo has them, a copy-only change once (a game: a frame from the headless build or the CI `web-build`). The images live on one orphan `pr-assets` branch per repo, under `<pr branch>/<file>`, never on the PR branch, and that branch is permanent because old PR bodies point at it. Write them with `gh api -X PUT repos/<owner>/<repo>/contents/<path> -f branch=pr-assets` when a `git push` to it is refused; a Vercel repo ignores the branch (`git.deploymentEnabled` in `vercel.json`). Embed them in the PR body as a before/after table (`https://github.com/<owner>/<repo>/blob/pr-assets/<pr branch>/<file>?raw=true`). A view that can't be captured here is named in the PR body with the reason. The `REVIEW` report says the pictures are in the PR.
- **A held PR's description is written for a person skimming it** (user ruling 2026-12-02): lead with one or two sentences on what changes for them, then show rather than tell. Pictures for anything visible (above); a Mermaid diagram, which GitHub renders, for a data model (`erDiagram`, changed tables only, new fields marked), a request or state flow, or a dependency chain; a table for options, before/after values, test and audit results. Finish with what to check and what was not verified. No diff narration.
- **A PR whose code needs something applied outside the repo says so first** (2026-12-02: a merged schema PR deployed before its migration and production was rolled back). A migration, an env var, a console or dashboard setting: the PR body opens with a warning block naming the step, who can do it, and what breaks if the merge lands first, and the `REVIEW` or `READY-MIGRATE` report repeats it. Where the repo deploys on merge, write the code to tolerate both states when it can.
- **A repo that deploys every commit to `main` lands routine work in batches** (2026-12-12: six squash merges in a row made six deploy attempts, and five were rate-limited by the account's daily cap, which every Vercel project shares). Merge the routine PRs that are ready into one `claude/batch-<date>-<n>` branch, merging each head without squashing. Open one PR that lists `Closes #N` and the head SHA of each member, and merge it with `gh api -X PUT .../pulls/<n>/merge -f merge_method=merge -f sha=<batch head sha>`, so it lands as one merge commit and one deploy. Close any member PR GitHub didn't mark merged, with a comment naming the batch PR. A migration PR, or one that is user-visible or urgent, lands on its own.
- Wrap every commit body and footer line at 100 characters: commitlint CI, where a repo has it, rejects longer ones, and no local hook runs here to catch it first.
- A gate you can't run here (network policy, no live database, no device) is reported as blocked with its reason, never skipped silently.
- **Merge it yourself, and don't ask first** (user ruling 2026-12-13: "Directors merge their own"; 2026-12-12 audit: about 260 `READY` messages each woke the company director, and wake-ups were most of its token use). You land your own routine PRs and batches. Before each merge, check that the head SHA is unchanged, CI is green and `main` hasn't moved ahead of the PR. Merge with the SHA pinned, then watch the deploy status on the merge commit: a failed deploy is a `BLOCKED` report, or a revert PR when the merge caused it. Only the report types below go to the company director; for `READY-MIGRATE` the company director applies the migration and merges the PR itself. A migration PR is a data-model PR: send `REVIEW` first and `READY-MIGRATE` only after the user approved it, with a link to the approval.
- **Message only to ask for an action or a decision** (same ruling: "Only actionable messages"). Never send `ACK`, `FYI`, `STATUS`, `LEDGER` or `DONE`. A ledger line goes as a comment on the ledger issue. Send a release that changes another repo's work straight to that repo's director.
- Report to the company director with `send_message`, five lines at most. The first line is the envelope `FROM <company>/<repo> → TO <company handle> · NEEDS <who: action>` (narrower than the company-ops envelope: no `none`, since every report asks for an action); then one of:
  - `READY-MIGRATE <repo>#<pr> <branch> <head sha> <approval link>`: a migration to apply, then the merge (the branch and SHA are the migrate workflow's `ref` and `expect_sha`)
  - `REVIEW <repo>#<pr> <url> <class>: <why, one line>` plus the preview URL
  - `NEEDS_CONTEXT <repo>#<issue>: <question, with the options>`
  - `BLOCKED <repo>#<issue>: <what, and who can clear it>`
  - `IDLE` when every assigned issue is closed or held: the company director assigns more or archives the session, but not while one of its held PRs is open and still wanted, or a PR merged after approval (migration included) hasn't got a green deploy
- Post review verdicts and anything unfinished to the issue before ending, because the container doesn't outlive the session.

## Context: compact, don't hand off

Owner ruling 2026-12-04: "we are going to use compacts (mainly autocompacts) and clears together to help with our new orchestration. clear only when completely done with something which will rarely happen as a director of all web apps. otherwise continute and compact".

A director keeps working and lets auto-compact run. It never hands off at a token count. `/clear` (or a fresh session) only when its assigned work is completely done.

- **Keep resume state on GitHub** so a compaction loses nothing: commit bodies with `Next:`, and verdicts and blockers as issue comments, written as they happen. After a compaction, re-read the issue and the last commit's `Next:`.
- **Gauge bands are informational.** A fresh cloud director is at 98k-135k on its first API call (measured 2026-12-03), so `setup-cloud.sh` sets `context-gauge` to a note at 200k and a warn at 250k in a single-repo session's `.claude/settings.json`; both say "auto-compact will run; preserve the issue number and `Next:`". The block band is `100000000`, far above any window: the gauge never blocks and never asks for a handoff.
- **Auto-compact window.** 300000 in every session: `setup-cloud.sh` writes `CLAUDE_CODE_AUTO_COMPACT_WINDOW` into the managed settings at spin-up (the owner's Settings value never reached a session). A director checks a new session's `get_session` -> `external_metadata.autocompact_state.effective_window` and reports any value other than 300000.
- **Replacement** happens only for a `failed` or archived session (see Replace above).

The cap is auto-compact; these hooks only inform. Multi-repo sessions and project threads run no hooks, so they get no notes: watch their `used_tokens` yourself (`docs/MIGRATION-cloud.md` section 6).
