---
name: qa
description: Use when running quality gates — tests, lint, typecheck, e2e, coverage — for any repo, or when verifying work before calling it done. Runs the repo's own gates with honest exit codes and compact output via qa.mjs.
disable-model-invocation: true
---

# QA

Run gates through the script — it keeps output honest and small:

```
node ~/code/claude-config/scripts/qa.mjs [repo]          # all discovered gates
node ~/code/claude-config/scripts/qa.mjs [repo] --list   # show what would run
node ~/code/claude-config/scripts/qa.mjs [repo] --gate e2e
node ~/code/claude-config/scripts/qa.mjs [repo] --changed [base]   # inner loop: tests for changed files only
```

Workers use `--changed` in inner loops (repo first, then the flag); the full `node scripts/qa.mjs <repo>` gate is what counts before a PR or a READY (in cloud, the PR's own CI can stand in where `cloud-company.md` allows it), since `--changed` skips lint, typecheck and e2e and finds tests by name or import graph only (a changed shared helper such as `lib.mjs` maps to no test). Its `NOTE` lines are not a pass, and changed code that no test covers is red, never green.

A full run (no `--gate`, no `--changed`) also repeats the test gate as `test+365d`, node's clock a year ahead (`scripts/clock-shift.mjs`; file times move with it), so a hard-coded date fails today. On a clean tree it then stamps the verdict for HEAD — `qa-stamp: PASS <sha>` or `FAIL`, in `<git common dir>/qa-stamps/` — and bash-guard opens a PR only on a PASS commit (#386): commit first, run qa, then push and `gh pr create`. No stamp if HEAD or the tree changed during the run. Only qa.mjs writes a stamp.

Gates come from the repo itself (justfile `check` recipe, else package.json scripts — `bun run` when `bun.lock`/`bun.lockb` exists, else `pnpm` — else marker files such as claude-config's `scripts/test/*.test.mjs`). Each runs foreground and unpiped; full output goes to `~/.claude/qa-logs/`, the console gets `EXIT:<code>` per gate, failure lines on red, and all four coverage metrics on green. A gate run holds a machine-wide lock (`~/.claude/qa-lock/`; `CLAUDE_QA_LOCK_DIR` gives a test a private one), so parallel worktrees queue: a waiter names the holder once, each gate log opens with the wait, and a dead or pid-reused holder is taken over (#384).

## Rules

- The exit line is the verdict — never a piped summary, never a remembered threshold. Read the repo's `vitest.config.ts` for its actual coverage numbers before quoting one.
- `just check` composition differs per repo — `--list` shows what a gate actually covers; don't quote it as covering e2e when it doesn't.
- Before e2e: the script warns when :3000/:3001 have listeners — `reuseExistingServer` silently drives whatever answers the port. Kill stale holders first (`cleanup.mjs --kill-port N`).
- Two vitest runs in one worktree collide on `coverage/` ("report directory already in use"), so any run alongside another passes `--coverage.reportsDirectory=<own scratch dir>` (strate-18).
- Cargo gates on Windows: Application Control blocks freshly compiled build scripts and test executables in a new target dir (os error 4551; `cargo-fmt.exe` too), so set `CARGO_TARGET_DIR` to an existing trusted target and run `rustfmt --check --edition 2024 $(git ls-files '*.rs')` (strate-18). When Smart App Control blocks the toolchain's own `rustc.exe`, reinstalling doesn't help. Run the gates on an allowed older toolchain instead: `rustup toolchain install <x.y.0> --profile minimal -c clippy -c rustfmt`, then `cargo +<x.y.0> …` and `RUSTUP_TOOLCHAIN=<x.y.0>` for `tauri build`. Name the toolchain in Verified, since CI still checks stable (strate-27: 1.99 blocked, 1.98.0 ran).
- A timing assertion bounds at 5× or more of the local run, because a CI runner ran about 3× slower than local and failed a 200 ms perf test that took 76 ms here (claude-config#163, 9941280). Changing one timing bound means checking every timing assertion in the repo, because 9941280 raised one bound and left two siblings failing every PR (#181).
- The domain CLAUDE.md's Definition of Done is the gate list for "done" — including the manual pass (playtest for games, hands-on browser QA for UI waves).
- `/code-review`'s effort level (`low` through `max`) is sticky across sessions — it reuses the last level you typed, even from an earlier session, until you type a new one. At `low`/`medium` it reports only high-confidence findings. Any coverage-first review pass must pass `high` explicitly rather than relying on the (unknown, possibly stale) default.

## Sign-off

Fold sign-off into one `AskUserQuestion` with the next gated step (push/PR, next task) — never a separate prose ask. Labels `Signed off — <next step, e.g. push/PR/merge>` / `No — found a problem`, neither `(Recommended)`; a `No` voids the next step's pick. Name the gated verb in the label: bash-guard reads only the answer text as approval, so a bare `Signed off` costs a re-ask (claude-config-123). One approving sign-off covers the branch's whole ship — push, PR, CI-fix pushes, merge — when the first push is a lone `git push <remote> <branch>` (#305).
