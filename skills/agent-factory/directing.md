# Directing — on-demand doc, not a skill

Read on demand when directing several tickets at once. `skills/INDEX.md` points here.

## What you are

The one director: you decompose, brief, spawn, ask the user, and own all git. Every other worker is an agent that you or another agent spawned (lanes and names: `SKILL.md`). In-session subagents are the default, because you ask every question once and keep one view of the batch. Questions from any agent bubble up to you, since AskUserQuestion is absent in subagents (#272 probes).

Other directors, Claude or Gemini, reach you only through private `company-ops` (`~/code/company-ops`, protocol in its README): `./inbox.sh join <company>/<repo>-local claude local <session id> "<repos>"` at start, `./inbox.sh check <handle>` at start, at each commit and at least every 30 min, `leave` when you stop, because nothing can wake a local session.

## Decompose into units, one GitHub issue each

"Unit" in plain text is whatever dispatch owns one ticket (an implementer or a `unit` agent); code-font `unit` is the agent type only. One issue per unit: `## Goal` / `## Done when` (checkboxes) / `## Out of scope`. A unit resumes from its own commit bodies plus the issue's Done-when, never a roster file. Two candidates touching the same file are one unit, serial.

## Allocate the singleton table up front

Assign every shared, exclusive resource before briefing: a distinct **dev-server port per unit** per web repo (never a repo's shared default), **one Godot editor at a time**, **one emulator/device per unit**, **one Playwright MCP browser profile**. QA serializes even when implementation parallelizes; that is the real concurrency cap.

## Run each unit

- Before you assign a ticket, search merged PRs and the code for it, because old tickets are often already built.
- Start each ticket with `node ~/code/claude-config/scripts/board.mjs start <repo>#<N> [--priority <Urgent|High|Medium|Low>] [--target <YYYY-MM-DD>]` (stamps an empty Start date with today and reports empty fields; also `set <ref> <todo|in-progress|review|qa|done>`, `sweep [--apply]`), then `node ~/code/claude-config/scripts/worktree.mjs new <repo-path> <slug> --branch chore/<slug>` (`feat/`/`fix/` by kind; harness work is `chore/`), so the board and the worktree never drift.
- Brief each unit with Goal / Scope / Done-when and its singleton; forbid `git stash`, `reset --hard`, push and PR, because a stash in a shared repo can take another unit's work.
- Keep rules every unit shares in one file beside the batch state, never in a scratchpad, and name the commit-message folder in each brief, because a scratchpad path dies with its session (the philosophy-audit batch's unit-rules.md named a dead one for two windows).
- Name every spawn `<role>_<kind>_<target>` from `session-name.mjs`, so audit and reflect group an issue's agents under it. Redo an existing name by SendMessage first only inside the resume bounds (SKILL.md Dispatch template: idle under 5 minutes, under 150k); a fresh dispatch picks a new role label (`review-2`), so the name you dispatch is the name you address.
- Starting a new batch in an already-titled window: `/rename` it to the new batch's director name (`session-name.mjs`) before the first spawn, because audit splits a window only at a title change and charges the rest to the old title (#436).
- Units leave work uncommitted plus a commit-message file (`What:` / `Verified:` (cmd → rc) / `Next:` / `Ruled out:`, no `Co-Authored-By` line: you add it) and you commit, because the auto-mode classifier blocks a subagent's `git commit` (3 blocks + 1 bypass in wave 5; 0 once units stopped committing).
- Cap each unit's final report at about 2k characters, detail in its commit-message file and gate logs, because a longer result is cut off and costs a SendMessage round-trip (2026-10-15 to 10-19).
- Post each review verdict, and the worktree's uncommitted state, to the issue as soon as it arrives, because a window can end without a handoff (3b14fba3's #243 PASS and #214 rounds were lost; the next window paid to review both again).

## Hand a whole issue to a `unit` (#385)

An issue with several Done-when boxes goes to one `unit` agent (`agents/unit.md`), which spawns `tester` → implementer → `reviewer` under its own charge, so no single agent carries the whole ticket (the flat tree put 434k and 347k in single implementers, #381). Your part shrinks to four steps:

- **Decompose** to issues, not briefs: one `unit` per issue, named `unit_issue_<repo>-<N>`, briefed with the issue number, its worktree, its singletons, the shared rules file, its commit-message file and a delegation cap (how many workers it may spawn before it must hand back): 7, 9 for a guard, i.e. tester, implementer and reviewer plus the two fix rounds (implementer and re-review) that a round-2 FAIL in a *different* finding class still allows, because #280's cap of 5 ended one reviewer short (#497). The review-round cap wins when both apply: 2 same-class FAILs escalate even under the delegation cap; the delegation cap only bounds spend when the classes keep changing, and a unit at it hands back `NOT READY`. The `unit` writes the worker briefs.
- **Verify READY** against source before acting on it: re-run each Done-when command the hand-back lists and compare the rc, read `git status --short` in the worktree against the tree state it reports, and read the reviewer's verdict, because a report can describe a tree that has since changed. `NOT READY` or a mismatch goes back as listed items inside the resume bounds, else to a fresh `unit` (`unit-2`), except a hand-back at the review-round cap, which is escalated, never re-dispatched (the cap applies to every unit, guard or not: `agents/ROUTING.md`).
- **Ask** the user everything the `unit` raised as `NEEDS_CONTEXT`, once, with AskUserQuestion.
- **Ship**: you commit from the `unit`'s commit-message file and run the ship question below. The `unit` never commits, pushes or opens a PR.

Read each `unit`'s and worker's peak context from `node scripts/audit.mjs --session <name> --with-agents` (the `**Agents per charge**` section, `peak ctx` column; "Runs over the hard line") and post it on the issue, so the tier's cost is on record. A one-box, one-file issue still goes straight to an implementer: a `unit` there only adds a hop.

## Ship

- Ask one ship question (AskUserQuestion) per PR covering its gated verbs (push, PR, merge), or one call with a question per repo led by its `owner/repo:` label for a multi-repo ship (a bare `repo:` lead is no label). The answer binds to the branch at its first canonical call — a lone `git push`, or a canonical `push && pr create` chain (shapes in hooks/README.md rule 8) — so CI-fix pushes ride on it until the merge; a non-canonical first call spends it one-shot and it never binds, so make the first gated call canonical (#305, #456).
- Rebase a branch cut before another PR merged and re-run its gates before its ship question, because a rule that landed in between can fail it (#275's mkdtemp ban vs the #271 A/B tests, 116f2c0).
- After a merge, sync main: claude-config runs plain `land.mjs sync` (it fast-forwards around live edits the incoming commits don't touch and refuses overlapping or staged ones, which you reconcile by hand; `sync -- <paths>` is for a `land.mjs start` lane merge only, because only there are the landed paths already on main's disk, and after a worktree-branch merge it fails "live edits differ"), any other repo `git -C <repo> merge --ff-only origin/main` (land.mjs sync refuses from another repo, #280).
- A Done-when box that makes a guard block more is briefed as a spike first: the unit builds only the block, runs `guard-replay.mjs <main> <worktree> --branch --days 60`, and stops with the allow -> BLOCK count before tests and review, because #440's rule 6 box showed 50 false blocks only after a unit had finished it. A change to a guard gets a bounded fresh-context re-review after each fix round, because green gates and the first review missed the #167 round-1 false allow. Bound each round to its listed items and file the rest; from round 2 on, list only regressions against main and unticked Done-when items, because 3 of #249's 4 fix-round regressions came from fixing false allows main also had. After 2 FAIL rounds on the same finding class (`agents/ROUTING.md`, #494), do not dispatch a third: escalate to the user, who may choose to ship the regression-free subset (revert what still regresses) and file the rest (#249 took 6). Units probe the guard by piping JSON to the hook, never by running the command, and write probe files with Write (reviewers too), never a heredoc or double-quoted script, because a #239 reviewer's heredoc ran a real `git push` on main and a #249 implementer's backticks ran `rm -f`. A guard that imitates an external parser is probed against the real one (`gh api markdown` for an issue body), because #419's comment check passed 104 tests and three reviews with four misreadings of GitHub's rendering.
- Tick a Done-when item that asks for a reproduction only with one; otherwise ask the user to accept the residual before merging, because #250 shipped (PR #251) on a probable cause with that box ticked.
- After a merge, verify from git/GitHub, then queue the next file-disjoint ticket in the same turn without asking, so no unit idles (memory: director-keeps-units-busy).

## Closing audit

Audit once from git and GitHub, never prose: each PR's state (`gh pr view <n> --json state`, confirmed by an empty `git diff --stat origin/main <branch-head>`) and each issue's closed state (`gh issue view <n> --json state`). No roster file or tooling.

Then Read `~/code/claude-config/skills/reflect/SKILL.md` and run it once for the batch.
