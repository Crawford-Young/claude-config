# Migration — cloud-only coding (2026-12)

Goal: every coding session runs in Claude Code on the web (claude.ai/code, desktop or phone), none in the terminal CLI. The Windows machine stays for what only it can do (section 5), not for coding.

Status: **prepared, not cut over.** Phase 1 (below) is built and verified in a cloud container on 2026-12-02. Nothing local was changed or retired.

## 1. How a cloud session gets the harness

A cloud session is a fresh Linux container with the session's repos cloned flat under one directory (`/home/user/<repo>`). It has no `~/code`, no `~/.claude/settings.json`, none of the junctions `setup.ps1` makes. Before this change a cloud session loaded each repo's own `CLAUDE.md` and nothing else: no universal standards, no domain file, no skill index.

`setup-cloud.sh` closes that. The cloud environment's setup script calls it on every fresh container, before Claude starts:

```bash
#!/bin/bash
# Harness bootstrap. The logic is versioned in claude-config/setup-cloud.sh.
if [ ! -d claude-config ]; then
  git clone -q --depth 1 https://github.com/Crawford-Young/claude-config.git || true
fi
if [ -f claude-config/setup-cloud.sh ]; then
  bash claude-config/setup-cloud.sh || true
fi
exit 0
```

claude-config is public, so a session that didn't attach it still gets a read-only copy of `main`. The script then:

1. Links `~/code` to the checkout directory, so every `~/code/claude-config/...` and `~/code/docs/...` path in skills, scripts and repo `CLAUDE.md` files resolves unchanged.
2. Runs `setup.sh`: skills, agents, rules and reference docs link exactly as on a local machine.
3. Generates `<root>/CLAUDE.md` from `workspace/cloud/CLAUDE.md` (the cloud rules, first so they win), the universal file, the domain file of each domain present (Godot project → games, Tauri or Expo → apps, other `package.json` → web) and `skills/INDEX.md`. Claude Code loads it for any cwd under the root, so the index needs no SessionStart hook.
4. Installs what the attached repos need: `just`, Godot 4.7.1 when a games repo is attached, and Git LFS objects (a cloud clone leaves pointer stubs).
5. Wires `context-gauge` and `subagent-budget` (with the cloud bands) and the `cloud-stop-guard` Stop hook into each checkout's `.claude/settings.json`, untracked or tracked (`scripts/cloud-hooks.mjs`, section 6).
6. Merges `autoCompactWindow` 200000 (and Opus 5.6 `effortLevel` `high` when unset) into `~/.claude/settings.json` and `CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000` into `/etc/claude-code/managed-settings.json` (`scripts/cloud-compact.mjs`, section 6).
7. Appends to `~/.claude/settings.json` deny rules for connector tools no coding session uses, and one allow rule for `merge-pr`, so auto mode's check doesn't refuse a merge (`scripts/cloud-tools.mjs`; owner ruling 2026-12-22). `merge-pr` is a copy of `scripts/merge-pr.sh` in `/usr/local/bin`; it checks its arguments and can only merge a pull request in a Crawford-Young repo.

It takes about 7 s with all 15 repos attached and never fails the session: each step warns and moves on.

## 2. Verified in a cloud container (2026-12-02)

| Check | Result |
|---|---|
| `bash claude-config/setup-cloud.sh`, all repos attached | rc 0, 6.7 s; `~/code` linked, 14 skills + agents + rules linked, 290-line `CLAUDE.md` with web, games and apps |
| dog-eat-dog `just import`, `just cache`, `just test` | rc 0; Scripts 38, Tests 714, Passing 714 |
| what-is-dark `just import`, class cache, `just test`, `just audit` | rc 0; Scripts 21, Tests 338, Passing 338; `unique=46 baseline=46` |
| `git lfs pull` (dog-eat-dog) | pointers replaced by real PNGs |
| pnpm self-switch to each repo's pin | 11.20.0 (creator-coach), 10.34.7 (Crawford-Young) |
| Anonymous clone of claude-config | ok |
| `node --test scripts/test/setup-cloud.test.mjs` | 3 pass |
| Fresh child session on this branch (setup script ran the shim) | `# Cloud sessions` in context at start; `~/code` linked; skills and agents linked; `implementer`, `reviewer`, `tester`, `unit`, `recon` listed as agent types; `create_session` available; its `send_message` report reached the parent |

## 3. What changes in the workflow

| Local harness | Cloud | Why |
|---|---|---|
| Worktree per branch under `~/code/.worktrees/`; main checkouts never leave `main` | The container is the worktree; the session works on its assigned `claude/...` branch | One container per session, nothing shared |
| `land.mjs` lane for claude-config (live junction surface) | Plain branch, PR, merge; edits go live in sessions started after the merge | No live surface to protect |
| Push, PR create and PR merge each need approval (bash-guard) | Branch push is free. Every PR merges on green gates, green CI and a reviewer pass (owner ruling 2026-12-22, `cloud-company.md`) | Unpushed work dies with the container; directors run the work end to end |
| Hands-on UI QA on localhost, before push | The director drives the change in a browser before merge; the Vercel preview URL is there when the user wants to look | The user can't reach the container's localhost |
| `gh pr`, `gh issue`, `gh search`, `gh project` | `gh api` REST only | Cloud GitHub proxy refuses GraphQL and porcelain |
| One director, agents spawn agents (depth 5) | One company director, one repo-director session per repo, in-session workers under each (`skills/agent-factory/cloud-company.md`). Subagent depth is 1; session nesting limit is 8 | Platform limit; user ruling 2026-12-02 |
| Continuation = pasted prompt into a fresh window | Same prompt, as the first message of a new cloud session | Unchanged in substance |
| `/rename`, statusline, WinRT toast | Session title in the app, no statusline, phone push notifications | Platform |
| Hooks enforce the must-hold rules | `context-gauge` and `subagent-budget` run in single-repo sessions, at wider cloud bands, plus `cloud-stop-guard`; no other harness hook runs (section 6) | A session reads only its repo's `.claude/settings.json`; the rest are not ported yet |
| `.env.local` with real credentials | None; placeholder env only (decision 6) | Environment variables are stored in plain text |
| Scheduled local tasks | Cloud scheduled tasks (the daily tech update already is one) | — |

## 4. Repo readiness

| Repo | Gates in cloud | Blocked or unverified |
|---|---|---|
| claude-config | `node --test`, frontmatter, harness-map, audit | `board.mjs` (GitHub Projects is GraphQL); `reflect-gather`, `audit` spend, `budget-replay`, `ab/` read local transcripts or run `claude -p` |
| dog-eat-dog, what-is-dark | Verified: import, GUT, launch, audit | Playtest gate needs a human on a build: dog-eat-dog has the CI `web-build` artifact, what-is-dark has no web export. Blender (`just export-course`) not installed; `download.blender.org` is outside the network policy |
| component-library, carsickyak-site, portfolio-website, InstrumentTuner, scheduling-advisor, Crawford-Young | Expected to run as in CI (ubuntu); not run here | scheduling-advisor: migrations and "verify against the live DB" need Neon credentials |
| creator-coach | Lint, typecheck | Unit and e2e suites start `mongodb-memory-server`, which downloads from `fastdl.mongodb.org`: not reachable under the current network policy (decision 7) |
| strate | Frontend gates; `strate-core` cargo gates (CI runs them on ubuntu) | `tauri build` on Linux needs WebKitGTK (not installed, CI builds on Windows). The `~/.claude` probe gate has nothing real to read |
| edge-deck | Frontend gates | CI is Windows-only and the shell uses `cfg(windows)` APIs; cargo gates and the app itself need the machine |
| metroduel | Jest, typecheck, lint | EAS needs `expo.dev` plus a token; device and Maestro QA need a phone |
| docs | — (prose) | Private, so it must be attached to any session that reads a spec |
| cybond-specs | — (issues only, no code) | Private; holds scheduling-advisor's specs, so that repo's director attaches it |
| flatline | Empty repo | — |
| roblox-tycoon | StyLua, Lune tests, `rojo build` (tools installed from its `rokit.toml` by `setup-cloud.sh`) | selene needs `setup.rbxcdn.com` and `clientsettingscdn.roblox.com` for the Roblox API dump (network policy; CI runs it). Studio sync, playtest and publishing need the machine |

## 5. What cloud-only costs

These depend on the terminal CLI or the machine itself. Each needs a call, not a port.

- **strate and edge-deck's Code panel watch local Claude Code.** They read `~/.claude/projects` and poll `claude agents --json`. With no terminal sessions there is nothing to show. Their data source would have to become the cloud sessions API, or the products pause (decision 4).
- **The profile repo's Claude usage card goes to zeros.** `ClaudeUsageExport` parses local JSONL; cloud usage never lands there (decision 5).
- **Harness evidence tooling loses its input.** `reflect-gather`, `audit`, `budget-replay`, `statusline/spend` and the `ab/` runner all read `~/.claude` transcripts, which in cloud live and die with one container.
- **Hands-on passes stay on hardware:** Tauri windows, the 2560x720 Edge display, phone builds, Blender authoring, 3D feel rides, `clip-edit` on local VODs. Remote Control can attach a machine folder to a cloud session for these.
- **`aderant/coe-skills`** is another org's repo and is not attached to the cloud GitHub scope.

## 6. Hooks (phase 2, partly built)

Only `context-gauge`, `subagent-budget` and `cloud-stop-guard` run in cloud. The rules the other hooks enforce are prose in `workspace/cloud/CLAUDE.md` until ported.

| Hook | Cloud fate |
|---|---|
| `bash-guard` | Not ported: its push, PR and merge approvals don't apply in cloud (owner ruling 2026-12-22). The `git add -A` and `.env` rules could port as they are |
| `context-gauge`, `subagent-budget` | Ported (#473). `setup-cloud.sh` step 5 runs `scripts/cloud-hooks.mjs` per checkout, which merges both hooks and the cloud bands into `<repo>/.claude/settings.json`: untracked, it is listed in `.git/info/exclude`; tracked (metroduel), it is merged in the working copy and marked skip-worktree (#475). Single-repo sessions only. The context cap in cloud is auto-compact; these hooks only inform, and multi-repo sessions and project threads read no hooks, so they get no notes |
| `cloud-stop-guard` | Cloud-only (#494). Blocks a turn's end once when a `claude/*` branch has uncommitted tracked changes, untracked files (ignored ones excluded) or commits on no remote; allows on `stop_hook_active` or a subagent payload, fails open. Wired by the same `scripts/cloud-hooks.mjs` pass |
| `agent-model-guard`, `fable-clearance-grant`, `pre/post-model-switch` | The model is picked in the app per session; the `FABLE OK` gate has no switch event to hook (decision 3) |
| `session-start` | Index now comes from the generated `CLAUDE.md`; the in-progress issue list needs `gh api search/issues` |
| `agent-name-guard`, `active-repo`, `browser-gate`, `notification-toast`, strate receiver | Drop: no tree, no statusline, no local Chrome, no toast, no strate |

**Wiring, verified 2026-12-03.** Hooks bind per checkout (the note here that a cloud session reads no `~/.claude/settings.json` was wrong: it does, see the auto-compact paragraph); a single-repo session reads its repo's `.claude/settings.json`, a multi-repo session only its `enabledPlugins`, and a project thread no hooks (code.claude.com/docs/en/settings.md, settings in cloud sessions). A probe session (throwaway branch `claude/probe-473-cloud-hooks`, a5a6a8e) ran the untracked file's hooks with `git status` clean: PreToolUse and PostToolUse on every tool, UserPromptSubmit on a `task-notification` spawn prompt, and a settings `env` override reached the hook. A cross-session `send_message` at ~254k was blocked by UserPromptSubmit (probe bands lowered to 120k), so notification and cross-session turns are covered and no Stop-hook fallback is needed. Transcripts sit at `~/.claude/projects/<cwd-slug>/<session>.jsonl` with the local `message.usage` and `isSidechain` shape, so `contextTokens` is unchanged.

**Tracked settings (#475).** A repo that commits its own `.claude/settings.json` (metroduel: `enabledPlugins`) gets the merge in its working copy, marked `git update-index --skip-worktree`. One file, so its tracked keys still apply; `git status`, `git add` and `commit -a` don't see the change, so it isn't committed or pushed. Rejected: `settings.local.json` (a cloud session doesn't read it), `assume-unchanged` (git may overwrite it silently), committing the hooks (they'd land in another repo). Cost: a checkout or pull that changes the tracked file stops with "would be overwritten"; run `git update-index --no-skip-worktree .claude/settings.json && git checkout -- .claude/settings.json`, take the update, rerun step 5's `cloud-hooks.mjs`. A ticket that edits the tracked file has the same cost: its edit is hidden too, and `--no-skip-worktree` exposes the hooks with it, so stage it with `node ~/code/claude-config/scripts/cloud-hooks.mjs --stage`, run from the repo (it takes `[<repo> [<hooks>]]` optionally and finds the hooks by file name, so a symlinked path is fine), which writes the file less the hooks and the cloud `CLAUDE_CTX_*` values to the index only and keeps the working copy wired and hidden (#476). Skipped, with a warning: a tracked file that differs from HEAD at setup (staged, edited or deleted), and a sparse checkout, where git clears skip-worktree on files present on disk and the hooks would show as modified (reviewer probe, git 2.43; cloud clones are shallow, not sparse). Other index rewrites (`git read-tree`) clear the bit too; `git status` then shows the file modified.

**Cloud bands.** Informational note at 125k and warn at 135k (2026-12-17, #489, retuned after 2.1.352; was 200k/250k, then 145k/155k; a 200000 window gives effective_window 180000 and, on Claude Code 2.1.352, compaction at threshold 144000, 80% of effective, so warn sits 9k before it; 2.1.351 used 90%), block at 100M so it never fires (owner ruling 2026-12-04: compact, don't hand off; supersedes 2026-12-03 "Hand off 250k, stop 300k"), set through the settings `env` (`CLAUDE_CTX_NUDGE`/`_WARN`/`_BLOCK`, plus `CLAUDE_CTX_CLOUD`, which makes every band text say auto-compact will run rather than run the continuation skill); local stays 150k/200k/250k, and the subagent-budget lines are unchanged. Why 200000 and not 150000: a director sits at 82k on its first API call and at 91k-94k right after a compaction (measured 2026-12-17; 98k-135k on 2026-12-03). A 150000 window (threshold 117k) left about 25k of working room: the web director auto-compacted three times in six minutes on 2026-12-17 (preTokens 117034 and 117405, first request after each about 92k). 200000 leaves about 50k of room and an estimated mean depth near 118k ((144k + 92k) / 2), against 164k audited under 300000.

**The cap is auto-compact.** The hooks only inform; multi-repo sessions and project threads read no hooks, so they get no notes. The owner's account auto-compact setting did not reach `create_session` sessions and did not backfill (probe 2026-12-03: `effective_window` still 980k, source `model-default`). The owner then set `CLAUDE_CODE_AUTO_COMPACT_WINDOW=300000` in Settings on 2026-12-04, "for all models"; it did not reach sessions either (2026-12-05: every director still 980k `model-default`, and an Opus session's context is 400k, so auto-compact at 92% of 980k never fired). Owner ruling 2026-12-05: set it in every session at spin-up. `setup-cloud.sh` step 6 first wrote it to `/etc/claude-code/managed-settings.json`. **Owner ruling 2026-12-17:** "using the auto compact command is not reliable. sessions are going to have to do that themselves whether through setup script or something else". Evidence from a live session (`get_session`, 2026-12-17): `autocompact_state` = {effective_window 280000, source "settings", threshold 257600}, from `~/.claude/settings.json` = `{"modelSettings":{"claude-opus-5-5":{"autoCompactWindow":300000}}}`, which the owner's `/autocompact 300000` wrote mid-session and which took effect live. So a cloud session does read the user settings file, and the earlier "reads no `~/.claude/settings.json`" note (2026-12-03) was wrong for it. `/etc/claude-code/managed-settings.json` did not exist in that container: its setup ran 2026-12-03 and containers outlive setup, so step 6 never ran there. In a container whose setup did run it, the file holds the value and the process env carries it (2026-12-17: both 150000, `get_session` source "env"). `scripts/cloud-compact.mjs` now merges `modelSettings.<id>.autoCompactWindow = 200000` for every `claude-*` id in `scripts/prices.json` into the user settings (primary) and keeps the managed write as a second path; a session runs `node ~/code/claude-config/scripts/cloud-compact.mjs` itself at any time (idempotent, one line), and a director checks `get_session` -> `external_metadata.autocompact_state.effective_window` afterwards: 180000 (threshold 144000 on 2.1.352). Effective is the window less a 20k output reserve; the threshold is whatever `get_session` shows: 80% of effective on 2.1.352 (144000), 90% on 2.1.351 (150000 gave 130000 and 117000, measured 2026-12-17). The env value is read at process start, so a session whose env already holds a lower value keeps it until restart.

## 7. Decisions

1. ~~Push policy~~ and 2. ~~UI QA order~~: ruled 2026-12-02 and 2026-12-22. Push is free and every PR merges unasked; the classes that used to wait for the user get an opus first review instead.
3. **Hooks.** `context-gauge`, `subagent-budget` and `cloud-stop-guard` are ported (section 6). `bash-guard` is not (section 6). Open: whether Fable needs a gate when the model is chosen per session in the app.
4. **strate and edge-deck.** Re-point at cloud sessions, keep a terminal lane just to feed them, or pause.
5. **Claude usage card.** Retire it, or keep it and accept zeros.
6. **Live-data work.** How a cloud session reaches Neon or Atlas: a per-session Neon branch via an API key saved as a network secret, or that work stays on the machine.
7. **Network policy.** Allow `fastdl.mongodb.org` (creator-coach tests); `download.blender.org` and `expo.dev` only if those lanes move.
8. **Board.** GitHub Projects moves need GraphQL. Keep the board on its automation only, or drop `board.mjs set`.

## 8. Cutover

1. Merge this branch (`setup-cloud.sh`, `workspace/cloud/CLAUDE.md`), the games `Justfile` change and the docs `.gitignore` change.
2. ~~Add the section 1 script as the cloud environment's setup script~~ (done 2026-12-02, Default environment).
3. Start a fresh cloud session on one web repo and one games repo; check the cloud rules loaded and run `qa.mjs`.
4. Rule on section 7; build phase 2 from the answers.
5. Run both lanes for one wave. Then retire the local side: `settings.json` hooks, the `ClaudeUsageExport` task (per decision 5), the junctions.
