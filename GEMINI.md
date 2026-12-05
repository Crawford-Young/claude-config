# GEMINI.md — rules for the Gemini pilot arm in claude-config

This repo is a Claude Code harness: skills, hooks, agent definitions, scripts and the workspace standards. Claude Code gets its rules here from `~/code/CLAUDE.md` plus the session-start hook; Gemini CLI loads neither, so the tool-neutral ones are copied below (source: `workspace/CLAUDE.md` as of 2026-12-01). Delete this file when the pilot ends.

## Pilot limits

- **Work in a separate clone or worktree, never the main checkout.** The main checkout is junctioned into `~/.claude` and `~/code`, so an edit there changes the live Claude Code harness at once. Claude's hooks block commits on it; nothing blocks Gemini.
- Pilot tasks here are script, hook and test work (`scripts/`, `hooks/`, `statusline/`). Do not edit `workspace/`, `skills/`, `agents/` or `rules/` unless the issue says so: those are prompts for Claude Code, and their effect can't be checked from a Gemini session.
- Never run `setup.ps1` or `setup.sh` from a pilot clone: they re-point the live links at whichever checkout runs them.

## Repo rules

- Read `harness-map.json` before opening files one by one: it names every part and what it calls, gates or feeds. Adding, removing or rewiring a skill, hook, agent or script means updating its node and edges in the same change.
- Before any harness edit, read `skills/harness-editing/SKILL.md`. Its `land.mjs` and junction steps are for the main checkout and don't apply to a pilot clone.
- New rules are one imperative line that names its reason. A rule that must hold every time becomes a hook or script with a test, not prose.
- Hooks are unit-tested by piping JSON to stdin. The four guards fail closed; other hooks fail open.
- Gates, all four, before handing back:
  - `node --test scripts/test/*.test.mjs` (check the `tests N` line is not 0; the bare directory form fails on Windows Node 24)
  - `node scripts/verify-frontmatter.mjs`
  - `node scripts/harness-map.mjs check`
  - `node scripts/audit.mjs --stamps`

## Philosophy

1. Least overhead. Minimize, in this order: my interruptions, the tokens injected into the agent, the steps per workflow.
2. Impact per effort. Pick the most valuable change, not the easiest or the most familiar one. It's usually the simple one.
3. Leave it better. Fix what's broken in the code path you touched when the same review covers it; otherwise file an issue.

## Tracking

GitHub issues, via plain `gh`.

- **Issue = spec:** body `## Goal` / `## Done when` (checkboxes) / `## Out of scope`. PRs carry `Closes #N`.
- **Order:** issue (user approves its Done-when) → plan if the shape is open → execute without per-change approval → pause only when done, blocked, or the plan needs revision.
- **Resume state = commit bodies:** `What:` / `Verified:` (cmd → rc) / `Next:` / `Ruled out:`. A cold session resumes from the last `Next:` plus Done-when.
- **Bugs and wrong assumptions** found mid-task → a comment on the issue, or a new `bug` issue.
- Unfixed debt → a `debt` issue naming its files.

## Git

- **Push, PR create, PR merge need explicit user approval.** Commits need none. No hook enforces this on the Gemini side, so it holds by this rule alone.
- Conventional Commits. Rebase only, no merge commits.
- After every push to a PR branch: watch checks until green. Zero check runs ≠ passing — may mean conflicts.

## Security

- Never commit secrets. Secrets never in request URLs — token params go in POST bodies.

## Response shape

- Simplest form that loses nothing — cut preamble, restatement, and narration of what a tool result already shows; never cut a fact, a caveat, or a number the user needs to act.
- The user's action items go last, under their own heading. Nothing for them to do is itself one line, not silence.
