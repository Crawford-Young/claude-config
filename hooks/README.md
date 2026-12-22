# Hooks

Cross-platform Node hooks (2026-08 restructure — the old PowerShell set is in
git history). A rule that must hold every time lives here or in a deny rule,
never as CLAUDE.md prose. **Fail-open is the default**: errors append to
`~/.claude/hook-errors.log` and exit 0 — check that log first when a hook
seems silent. **Guards opt into fail-closed** (`bash-guard.mjs`,
`agent-model-guard.mjs`, `pre-model-switch.mjs`, `browser-gate.mjs`, via `run(..., { failClosed:
true })`): a fail-open guard failure is silent and unbounded (a crashed
`bash-guard` waves through `git add -A`; a crashed `agent-model-guard` waves
through an unclearanced usage-billed dispatch), while a fail-closed failure
is loud, immediate, and recoverable: no guard is wired on the file tools, so
the Edit tool that fixes a crashed guard stays reachable. A payload a guard
can't parse (malformed JSON) fails closed too, since nothing was checked.

| Script | Event (matcher) | Does |
|---|---|---|
| `bash-guard.mjs` | PreToolUse (`Bash\|PowerShell`) | Blocks: `git add -A/--all/.` and `git commit -a` in any flag order, in a shared checkout (a main checkout under the workspace root; a linked worktree, a repo outside the workspace and `git add -N` pass, and a dir the guard can't resolve or place in a repo counts as shared, #368); staging/committing `.env` files (`.env.example` allowed); gate commands (by command word, incl. `cargo test/clippy/fmt --check` and `just` gate recipes) piped onward (one fixed message: run the gate unpiped, redirect it to a log and `echo rc=$?`, #368); PS `Set-Content`/`Out-File`/`Add-Content` and the `sc`/`ac` aliases (mojibake); branch switches, file restores and commits on main in the claude-config main checkout (`land.mjs` commits from its own worktree); `git push`/`gh pr create`/`gh pr merge` without an approving AskUserQuestion answer or typed user prompt in the transcript (`git push --dry-run` and remote branch deletes — `--delete`/`-d`, all-`:branch` refspecs — exempt; more than one gated verb in one command is blocked unspent; an approval whose first gated call is a lone canonical `git push <remote> <branch>`, `gh pr create` or `gh pr merge` covers that branch's whole ship, #305). A PowerShell `if`/`elseif`/`while` condition is read as a command, so a gated verb inside one is gated (#214). Every rule matches a command by name, its basename less `.exe` in any case (`C:/…/git.exe`, `GIT`), read through `env`/`timeout`/`nohup`/`time` and their options, so `timeout 60 git push` is gated (#239), and through bash's `command`/`exec`/`builtin` with their options, stacked, and `env -S`/`--split-string`'s string, so `command git push` and `env -S 'git push'` are gated too (a lookup, `command -v`/`-V`, and a bare `exec >log` redirect run nothing, #420). Since #427: a redirect and its target are skipped wherever they stand (`>log git push`, `git >log push`, `2> f git push`); `builtin` runs only a builtin, so `builtin git push` runs nothing while `builtin command`/`exec`/`eval`/`cd` read on; `command`/`exec`/`builtin` are bash-only (under PowerShell they run nothing; `env`/`nohup`/`timeout`/`time` stay read); `env -S` reads GNU env's escapes (`\_` separates words, `\c` ends the string); a substitution is part of its word, so `x=$(command git push)` is one gated verb; under Bash an unquoted backslash is removed (`g\it push` is git push, and an unquoted `C:\a\b` is bash's `C:ab`, #440); and `env -C`/`--chdir <dir>` runs its call at `<dir>`, where every rule that reads a call's dir judges it. A shell's line is parsed as commands past `bash -c`/`sh -c` (`-c` alone or in a flag cluster: `bash -lc`), `powershell`/`pwsh` `-Command`/`-c`, and `eval`/`iex`. These are the shapes real sessions use: #291 cut the readers for every other prefix (`sudo`, `nice`, `strace`, `watch`…), runner (`xargs`, `find -exec`, `parallel`) and shell (`cmd /c`, `zsh`, busybox, `-EncodedCommand`), which only guard development ever ran, save two `xargs` payloads read past xargs's own options (#327): `xargs git add` (not `-N`) is a sweep under rule 1 (and a `.env` stage under rule 2) and `xargs git checkout-index -f` a restore under rule 6. Static, so best-effort — a script file is out of sight. Also blocks a `node`/`bun` `-e`/`--eval`/`-p`/`--print` script or a `deno eval` script holding a substitution its shell runs before the runtime starts — in bash an unescaped backtick or `$(` outside single quotes, in PowerShell a `$(` (a backtick is its escape char) — as a JS template literal in a double-quoted `node -e` did during #249: single-quote the script or Write it to a file (#258; read through prefixes, groups and a shell's `-c` line). Also blocks a `gh issue edit --body/--body-file` that drops or rewords a line of the issue's live body (ticking a box passes, and so do added lines unless one holds a `<!--` outside a code span or fence, which blocks as a rewrite; a box moved into a fence or `<details>` is lost) or whose body it can't read, unless the user's approval names the issue and allows one rewrite (rule 13, #388; the message points at `gh issue comment`). Gates `gh pr create` on a `qa.mjs` PASS stamp and `gh pr merge` on fresh green checks (rule 8, #386). |
| `browser-gate.mjs` | PreToolUse (`mcp__claude-in-chrome__.*`) | A visible browser needs consent: the latest AskUserQuestion answer must match `/\b(browser\|chrome\|launch\|playwright\|headed)\b/i` without the push gate's refusal words. Granted **per session** — `session_id` recorded in `~/.claude/browser-gate-sessions.json` (`CLAUDE_BROWSER_GATE_STATE` overrides), later calls pass. `tabs_context_mcp` / `list_connected_browsers` are never gated. Shared logic (`browserGateReason`, `latestAnswer`) lives in `_hooklib.mjs`; only this gate calls `browserGateReason` (bash-guard no longer gates headed Playwright). Fails closed. |
| `agent-model-guard.mjs` | PreToolUse (`Agent`) | A model-omitted dispatch on a frontmatter-less type gets `model: sonnet` via `updatedInput` (with `permissionDecision: allow`, which is the only documented pairing; ledger line `FILL`) when the session model is known and not billed. Otherwise it blocks (#74). Also blocks `fable\|mythos` dispatches without a live clearance marker; blocks forks on a live (or undeterminable) fable/mythos session. Ledger: `~/.claude/fable-dispatch.log`. Fails closed. |
| `agent-name-guard.mjs` | PreToolUse (`Agent`) | In company context only (main session: a `custom-title.json` title in the new grammar, role + charge, or a legacy `director-*`; subagent caller: its `meta.json` name, else description, is a new-grammar name, a legacy tree name, or a legacy typed name with a role; elsewhere every spawn passes, named or not), a spawn's name (`name`, else `description`) must be lowercase in the new grammar `<role>_<kind>_<target>` (lib's `parseAgentName`, built by `session-name.mjs <role> <kind> <target…>`) or a legacy tree name with a worker, for in-flight batches. Blocks a missing or off-grammar name; no subtree, scope or leaf rules (#360). A block holds beside agent-model-guard's allow + `updatedInput` (deny wins, as the Agent SDK hooks page documents; unverified live for the CLI). Fails open: naming isn't a safety boundary (#272). |
| `fable-clearance-grant.mjs` | UserPromptSubmit | `FABLE OK` in the user's own prompt writes the single-use 30-min marker the Agent guard consumes. Speed bump + audit trail, not a hard gate. |
| `pre-model-switch.mjs` | PreModelSwitch | Blocks a `/model` switch **to** fable/mythos without a live `FABLE OK` marker (exit 2), consuming the same single-use 30-minute marker as the Agent guard. Switching away is never gated and never spends clearance. Ledger: `~/.claude/fable-dispatch.log`. Fails closed. |
| `post-model-switch.mjs` | PostModelSwitch | Records which model each session is on to `~/.claude/current-model.json`, keyed by `session_id`, newest 50 kept. Not a gate — it is the data `agent-model-guard.mjs` reads to catch a fork on a live fable session. Fires on Claude Code's own switches too (e.g. session resume), which is why records are never expired by age. |
| `context-gauge.mjs` | UserPromptSubmit, PostToolUse | Reads the live context size from the transcript and forces a deliberate checkpoint before the session gets costly. Bands are **absolute tokens** — note at 150k (stop at the next green commit), louder at 200k (checkpoint, then the continuation skill), **blocks at 250k** on UserPromptSubmit; a known window only floors the block (`min(250k, 0.94 × window)`). PostToolUse emits the same notes as `additionalContext` (a block is announced once, never enforced there; subagent calls skipped); both triggers share one state file so each band fires once per session, decided under a `withClaim` lease so parallel calls crossing a band together announce it once. Escapes: any `/`-prefixed prompt, or `CONTEXT OK`. Bands re-arm when context drops back under the nudge line. Each state write sweeps week-old files (dead sessions and their claim/temp sidecars) from the state dir. Tune per band with `CLAUDE_CTX_NUDGE` / `CLAUDE_CTX_WARN` / `CLAUDE_CTX_BLOCK`, or the floor with `CLAUDE_CTX_WINDOW`. With `CLAUDE_CTX_CLOUD` set (cloud, #473) every band text is informational ("auto-compact will run; preserve the issue number and `Next:`"): no handoff, and cloud sets the block far above any window (`skills/agent-factory/cloud-company.md`). |
| `subagent-budget.mjs` | PreToolUse (no matcher) | The hand-back budget stop **inside subagents** (#381): acts only when the payload carries `agent_id`, on that subagent's own context (input + cache read + cache write of its latest request, read from `<session>/subagents/agent-<agent_id>.jsonl`). **150k** soft: one note per agent as `additionalContext` (finish the current step, write the commit-message file if the task keeps one, hand back with what is left), given again if the transcript shows it never arrived. **200k** hard: every tool but `Read`, `Write`, `Edit`, `MultiEdit`, `SubagentHandback` and `ToolSearch` is blocked (exit 2) with that instruction, and `Read` too from 220k. Main sessions are untouched (context-gauge's) and leave before any harness module loads. Tune with `CLAUDE_CTX_AGENT_SOFT` / `CLAUDE_CTX_AGENT_HARD`. Fails open. |
| `cloud-stop-guard.mjs` | Stop (cloud only) | Blocks a stop (`{"decision":"block","reason":...}`) while the session's `claude/...` branch holds work a container end would lose (#494): uncommitted changes to tracked files, untracked files (gitignored and `info/exclude`d ones are filtered by git; at most ~10 are named), or a commit on no remote (`git rev-list HEAD --not --remotes`, so pushed with or without `-u` counts). The reason names what is unpushed and the real branch. `stop_hook_active: true` or a payload with `agent_id` allows at once, so it blocks a stop once, never loops; detached HEAD and a cwd outside git allow quietly; an unborn branch skips only the unpushed-commit check; a narrowed fetch refspec or a push by URL leaves no remote-tracking ref, so it still blocks once (known false block); git calls time out at 5 s and fail open; acts only with `CLAUDE_CTX_CLOUD` set; not registered for `SubagentStop`. Fails open. |
| `session-start.mjs` | SessionStart | Emits the skill index (`skills/INDEX.md`) on every source, then open `in-progress` issues across owner Crawford-Young (one `gh search issues` call, at most 10, 3 s cap, silent on failure; `SESSION_START_GH` stubs it in tests); adds one line when `~/.claude/hook-errors.log` gained entries from the live `hooks/` directory since the last session start (count + newest hook; worktree/scratch/copy stacks ignored; marker `~/.claude/hook-errors.seen`, silent on first run); on startup/resume/clear adds one `/rename <role>_<kind>_<target>` line when the session's `session_title` is absent or not a grammar name (auto `code-51`, free text; #282), silent for a named session and for a window the hook titles itself; after a compaction adds the re-orientation reminder (domain CLAUDE.md reload). On startup/resume of an untitled session in a ticket worktree (branch `feat/<N>-…` etc.) it outputs JSON instead, the same text as `additionalContext` plus `sessionTitle: issue_<repo>-<N>` (#344, #360); an existing `session_title` is never overwritten. |
| `active-repo.mjs` | PostToolUse (`Write\|Edit\|MultiEdit\|NotebookEdit`) | Records the git checkout of the edited file as `{ top, ts }` in `~/.claude/active-repo/<session_id>.json` (`CLAUDE_ACTIVE_REPO_DIR` overrides), so the statusline names the repo actually being edited, worktrees included, rather than the launch dir. Toplevel only — the statusline reads branch and worktree from `.git` at render. Prunes records older than a week. Never blocks (#77). |
| `notification-toast.ps1` | Notification | Windows WinRT toast (WezTerm has no native notifications). Stays PowerShell — Windows-only integration. |
| strate receiver (`http`, no script here) | PermissionRequest | POSTs the event to `http://127.0.0.1:47615/hooks`, wired from strate's README (strate#15, `0e02a56`, 2026-10-08). **Observes only**: strate's receiver answers `204` with an empty body (no decision) before any store work, so it never allows or denies, and a prompt still reaches the user. The port is served by strate, only while it runs with `STRATE_HOOK_PORT=47615`; with nothing listening, the 2 s `timeout` ends the call as a non-blocking error (fail-open). Lives in `~/.claude/settings.json` only. |

## bash-guard details

**Commands, not text** — the git rules (1, 2, 6), the gate-pipe rule (3),
the cmdlet rule (4) and the push gate (8) read parsed commands, so quoted text
never trips them: `grep -rn "git add -A"`, `grep -n "Set-Content"` and
`npm view vitest | tail` pass, while `bash -c "git add -A"` still blocks. Rule 3
blocks a gate (`pnpm test`, `node --test`, `just check`, `cargo clippy` …) with
any command after it in its pipeline — grep and tee mask the exit code too.
The billed-launch rule (7) and the stamp rule (14) still match raw text, so a
command that only *mentions* them can be blocked. Workaround: Write the content to a file, then
run the file.

**Substitutions are commands (#92)** — every body the shell runs is parsed as
a command: `` `…` ``, `$(…)`, `<(…)`, bare or inside double quotes, a
double-quoted `-m` payload, or an unquoted-delimiter heredoc (`<<EOF`). So
`node -e "x = \`gh pr merge 5\`"` is a gated merge (and blocked outright, as
an eval script the shell substitutes into: #258). Single-quoted text,
escaped backticks and `<<'EOF'` bodies stay literal. A heredoc fed to
node/python/deno/bun is that language's code, not shell, and is read as data.

**Nesting is bounded (#167)** — blocks, groups, substitutions and shell
strings are followed at most 100 levels deep. Each level re-reads its body, so
a deeper command would cost quadratic time and overflow the stack: it is
blocked with its own reason instead of a guard crash.

**Guard scoping** — three rules about *what a rule is allowed to read*, each one a
fixed false verdict; change them only with a test:

- Quoted `-m`/`--message` payloads are stripped first. A commit message is prose:
  `git commit -m "handle .env loading"` stages nothing and must not block.
- Flag rules are scanned **per clause**, so `git add -p a.ts && grep -A 3 x a.ts`
  is not a `git add -A`.
- The git rules judge each **git call** — a clause whose command word is
  `git` (quoted text and `echo "git commit"` are not calls; `bash -c "…"` is
  parsed) — in the repo it runs in: the payload cwd walked through every
  literal `cd`/`Set-Location`/`pushd` clause **before that call**, in text
  order, then `-C`. The workspace root is not itself a repo, so
  `cd <repo> && git commit` is the shape they must see, and
  `cd a; git status; cd docs && git commit` commits in docs. Only a literal
  target is read (#368): `~` expands, and on Windows a Git Bash `/c/…` target
  is `C:/…`, but a variable or substitution (`cd $d`, `cd "$(…)"`,
  `cd $HOME/x`), `cd -`, a `popd`, an option the guard doesn't know, an
  unquoted Bash `cd C:\a\b` (bash drops the backslashes and reads `C:ab`
  relative to the drive, so the cd usually fails and the next `;` clause runs
  where it left off; the dir is unknown either way, #440; quote it or use `/`),
  or a relative `-C` from one of those makes the repo unknown until the next
  literal `cd` or absolute `git -C`. A literal target that is no dir at hook
  time (a typo) fails in the shell, which stays where it was: a call past the
  `&&` chain that cd heads (after `;`, a newline or `||`) is judged in both
  dirs, so `cd <worktree>/typo; git add -A` from a main checkout is rule 1 and
  `cd /typo; git commit` from the claude-config main checkout is rule 6, while
  `cd /typo && git commit` is neither (#382); nor is a call past `cd X || exit 1`
  (an `||` branch ending in `exit`, alone or in `{ … }`) or inside
  `if cd X; then … fi` / `while cd X; do … done` (both dirs from the
  else/elif/fi/done on). A dir an earlier `mkdir`/`md`, `git worktree add` or
  `git clone <url> <dir>` in the line names, or an ancestor of one, counts as
  there; `worktree.mjs new`'s path is not read (it sits in no repo at hook
  time, where rule 1 fails closed anyway). A bash `( … )` subshell, pipeline stage or
  background job keeps its cd to itself; PowerShell runs a group and a stage
  in place. Rule 1 counts an unknown dir as a shared checkout (use a literal
  path); rule 6 does not judge a call there, so a mistyped `cd C:\…; git commit`
  from the claude-config main checkout passes, as `cd "$X"; git commit` does
  (accepted residual, #440).
- **Push/PR approval (rule 8)** — `git push` (`-C` composes the same as the
  git rules; `--dry-run` and remote branch deletes are exempt), `gh pr create` and `gh pr merge` are
  parsed by command word, same as `git`. Approval comes from the transcript:
  the hook walks `transcript_path`'s JSONL backward for two candidates — the
  latest record carrying `toolUseResult.answers` (an AskUserQuestion answer)
  and the latest prompt the user typed in an interactive session (#180:
  `origin.kind` human, `promptSource` typed/queued/suggestion_accepted, not
  meta, sidechain or compact summary; pasted blocks and system reminders
  inside it are cut). Peer and teammate messages, task notifications, tool
  results, hook feedback, scheduled wakeups and `claude -p` prompts never
  count. A prompt a model can supply as a launch argument — any record in a
  `claude --bg` session (`sessionKind`), or a process's first prompt
  (`turnPosition.promptIndex` 1, or no assistant turn before it) — never
  approves, but it still refuses: "stop" as the first prompt after
  `--resume` holds an older approval back. Newest first, the first that approves wins. An answer that doesn't
  approve blocks, as before #180, and so does a typed prompt that refuses
  (`denies()`, or stop/cancel/abort/nope/nah/later/actually). A neutral typed
  prompt ("also fix the typo") defers to the older candidate. An answer
  approves when some answer value matches
  `/\b(commit|push|pr|pull request|merge|ship|land)\b/i` and
  `denies()` in `_hooklib.mjs` doesn't refuse it: a hold word (hold, wait,
  not yet, review first) anywhere, an answer opening with "no", or a negator
  (no/not/never/don't) with an act word within the next four words. So
  "push and pr but dont know if…" approves and "don't push yet" refuses
  (#96). The browser gate uses the same `denies()`. A typed prompt is prose,
  so it approves only when every word is a ship word (`SHIP_WORDS`: acts,
  lgtm/ok/yes-style filler, it/the/and…), one is an act (push, pr, pull
  request, merge, ship, land), and there is no question mark: "lgtm push and
  pr", "ok, merge it" and "land it" approve; "PR #183 failed CI", "push it
  once I review", "Push — actually no" and task briefs don't. In a replay of
  the real typed prompts on 2026-10-13, the answer wording alone would have
  approved 11 briefs and asides, while this rule approved only the 2 real
  approvals. Nothing stops a model appending a forged line to its own
  transcript file; that has been true of the answer path since it was
  written. Each approval (keyed by its record `uuid`; an approving record
  without one blocks) keeps its state in `~/.claude/push-gate-approvals.json`
  (`CLAUDE_PUSH_GATE_STATE` overrides). If its first gated call is a lone
  canonical command (below), it binds to the `host/owner/repo#branch` that
  call ships and covers that branch's whole ship (#305): every push, one
  `gh pr create`, and one `gh pr merge`, which uses it up (`--auto` counts as
  the merge but leaves CI-fix pushes open; `--disable-auto` counts as
  neither). After that, every gated call under it must be a lone canonical
  command for that same target; anything else blocks with "Nothing was
  spent". If its first gated call is anything else, it stays one-shot as
  before #305: `push`, `pr create` and `pr merge` once each, and it never
  binds — no step beside a gated call can be trusted to leave its target
  alone (#456 review: `git stash branch`, a `.git/HEAD` write, `-c
  core.fsmonitor`, `printf -v PATH` all move it), so a CI-fix push after
  `cd … && git commit … && git push …` needs a new answer. A command with more than one gated verb passes only
  as a canonical chain (#456): CALLs joined by `&&` (PowerShell: or `;`),
  each read live before any runs, all shipping one target, a create and a
  merge at most once, a merge last (`git push -u origin b && gh pr create
  …`); any other is blocked unspent. A chain's binding is never released,
  and only its last call's create or merge is refunded when it errors: its
  earlier calls may have shipped. One AskUserQuestion with a question per
  repo approves each repo on its own (#456): a question's lead is a repo
  label only when it is `owner/repo:`, any case (`Crawford-Young/claude-config:
  push, PR and merge?`); a bare `repo:` or `Approval:` is none, since nothing
  the hook could check (a checkout on disk can be faked) tells a repo name
  from a word. Once any question leads with a label, a call takes only the
  answers whose label names exactly its owner/repo and binds under
  `<uuid>#<owner/repo>`; a repo no label names blocks, and so do a remote
  that isn't exactly host/owner/repo (a `..` or extra segment), a call
  whose repo the guard can't read (not canonical), and an answer an earlier
  hook version already bound whole; a refusal on any of its own questions
  wins. With no label, the answer binds once as before.
  Canonical means each call of
  the whole command is `[cd <abs path> && ] CALL [2>&1 | >/dev/null |
  2>/dev/null]* [| tail|head -N | -n N]` (PowerShell may use `;` after the
  cd), read by its own strict tokenizer: plain words, `'…'`, and `"…"` with
  no `$` or backtick, plus Claude Code's `"$(cat <<'EOF' … EOF\n)"` PR body.
  CALL is one of `git [-C <path>] push [-u|-f|--force-with-lease[=…]|-q|…]
  <remote> <branch>` (a plain remote name, resolved with `git remote get-url
  --push --all` to exactly one URL; a branch, `refs/heads/<b>` or `HEAD` for
  the checkout), `gh pr create [flags]` (branch from `--head`, `owner:` only
  the repo's own, else the checkout) or `gh pr merge [<N>|'#N'|<branch>|<PR
  URL>] [flags]` (a number or URL looked up with `gh api …/pulls/<N>`, about
  1–2 s; none: the checkout). The repo is the remote's URL, `-R`, the PR URL or the
  checkout's gh remote. Target, checkout, remotes and config are read live
  at each call, so a checkout or `remote set-url` in an earlier Bash call
  changes the target and blocks. Not canonical, besides anything outside the
  grammar: push config that could send the push elsewhere
  (`remote.<r>.push`, `mirror`, several push URLs, a matching `insteadOf`/
  `pushInsteadOf`, `push.followTags`, `push.recurseSubmodules`,
  `push.default` upstream/tracking with a `branch.<b>.merge` naming another
  branch, a legacy `.git/remotes`/`.git/branches` remote with no
  `remote.<r>.url`), a git config the guard can't read, any
  `GIT_DIR`/`GIT_WORK_TREE`/`GIT_COMMON_DIR`/`GIT_NAMESPACE`/`GIT_CONFIG*`
  or `GH_REPO`/`GH_HOST` in the hook's env, a PowerShell cd path holding a
  wildcard char (`[ ] * ?`), a detached HEAD, a failed PR lookup. Refunds (#147): one-shot spends as before; a bound create or merge
  whose tool_result is `is_error` is undone, and a binding whose every call
  errored is released, so the next call counts as a first. An error whose
  text is gh's `failed to delete local|remote branch` refunds nothing: the
  merge went through before its cleanup failed (#317). A
  missing/unreadable transcript or no approving record
  blocks with a message telling the model to ask via AskUserQuestion and
  retry. A non-gated command never reads the transcript.
  Ship readiness (#386), checked before the approval so its block spends
  nothing: `gh pr create` needs a `qa.mjs` PASS stamp
  (`<git common dir>/qa-stamps/<sha>.json`) for the commit its PR opens on —
  the branch a chained `git push` sends, else the remote branch head; `gh pr
  merge` (`--auto` too) needs check runs on the PR head, every one finished
  with conclusion success, neutral or skipped (a running or red check blocks,
  named), none older than 60 minutes, and a head not behind its base. Every run
  the API returns counts (its default `filter=latest` already keeps only a
  re-run's latest attempt, so two runs of a name in one suite are two jobs). A
  name that ran in more than one suite (a workflow on
  both push and pull_request, or two workflows with a job of that name) counts
  in each: a red run — any conclusion but success, neutral, skipped or
  cancelled — always blocks, and only a cancelled run, or one finished green
  over 60 minutes ago, is passed over, when a later run of that name in another suite finished
  green (not skipped) within the 60 minutes. Later means the later
  `started_at` when both runs have one, else the larger id; a skipped run
  never passes another over. A block on such a
  name asks to re-run each workflow run that holds it. The
  guard reads that head before the command runs, so in `git push <r> <b> &&
  gh pr merge …` the pushed local commit must already be the PR head (a
  no-op push passes); otherwise it blocks: push alone, wait for CI to go
  green on the new head, then merge. Reads go through `gh api` (REST); a
  create or merge in a non-canonical command, and any state the guard can't
  read, blocks — save non-gated steps after a command's single gated call,
  joined by `&&` or `;` (`gh pr merge 12 --squash --delete-branch && git
  checkout main && git pull`): they run once it is done, so readiness reads
  only the part up to that call, which must be canonical. A chain with more
  than one gated call (a push plus a create or merge) gets no such cut: the
  approval gate reads it as a whole, so trailing steps make it non-canonical
  and it blocks unspent. A step before the call, a pipe into one, a
  background `&` or a `||` still blocks. A `gh pr create`/`merge`
  with `--help` or `-h` (not a flag's value), read off the canonical
  tokenizer's words, reads nothing here; the approval gate reads it as
  before. A `--help` the tokenizer can't reach — after a `#` comment, a
  redirect or an expansion — is no help, so the call blocks as unreadable.
  `gh pr create --web` (`-w`) is read like any create. While
  Actions is off every merge blocks — intended. `CLAUDE_SHIP_API_STUB` (a
  JSON file of path → response) answers `gh api` in tests.
- **Issue-body edits (rule 13, #388, `hooks/issue-body.mjs`)** — a `gh issue edit` with `-b`/`--body`/
  `-F`/`--body-file` (attached short forms too) is compared with the issue's
  live body (`gh issue view <N> --json body`, `-R`/an issue URL's repo or the
  cwd's; a `-R` URL such as `https://github.com/o/r` is read as its repo,
  `o/r`, and names its host, github.com included: gh takes a URL's host over
  `GH_HOST`). An issue body is only ticked or added to: every non-blank live
  line must survive, in order, unchanged or as a task item ticked `- [ ]` →
  `- [x]` (bulleted or ordered; a ticked box may change case); added lines
  pass anywhere. Un-ticking, re-indenting, reordering and rewording are a
  rewrite. A live line matches only a line in the same context: inside or
  outside a fenced code block (```` ``` ```` or `~~~`, fence lines
  included; read as GitHub does: an opener or closer has at most 3 spaces
  of indent, a backtick opener's info string holds no backtick, and a
  closer is the opener's character only, at least as many, then only
  spaces or tabs), and inside or outside a `<details …>` … `</details>` block
  (nesting counts; a tag split across lines, `<details` / `open>`, counts
  on its first line, #438), so a box moved into a fence or a `<details>` block is
  lost (#430). HTML comments fail closed (#430): the guard does not read
  what a comment hides. A line of the new body holding a `<!--` outside a
  fence and outside an inline code span (a backtick run to the next run of
  the same length on its line, a backslash-escaped backtick opening none,
  as GitHub reads it, #438; a span GitHub carries across a line break is
  not read; a four-space indent is no code block here) must be one
  matched to a live line, wherever any `-->` sits; else the edit blocks,
  naming that line, with a rewrite's approval as the remedy. Openers the
  live body already holds, kept in order, pass; a `-->` alone is not
  checked; a lost live line is reported first. A body the guard can't read
  counts as a rewrite too (fail-closed):
  stdin, a substitution or variable, a live body gh can't fetch, a `GH_REPO`
  in the command with no `-R`/URL naming the repo, a `GH_HOST` with no
  `-R host/owner/repo`/URL naming the host, a `--body-file` unless the
  edit runs once (the other steps bar `cd`/`pushd` and a trailing redirect,
  `tail`, `head` or `jq` stage that redirects no output to a file — an fd
  dup such as `2>&1` or `2>& 1`, or `>/dev/null`, `/dev/stdout` or
  `/dev/stderr`, may stay — are later top-level pipelines, with no loop, function or
  background `&` that could rerun it; an earlier step may write the file), and
  an unreadable target. A `"$(cat <<'EOF' … EOF\n)"` heredoc body is read as its text; an
  unquoted `#…` word starts a shell comment and ends the call's words; a
  `{ …; }` group's closing `}` is no step; in bash a double-quoted
  backslash-newline is dropped, and on Windows a Bash `/tmp/…` path is read
  from Git Bash's `/tmp` mount (`os.tmpdir()`), PowerShell's as written. A
  `gh api` write of an issue body is blocked outright, with no approval path
  (#419): a REST `repos/<owner>/<repo>/issues/<N>` or `repositories/<id>/issues/<N>`
  endpoint (no further segment) with a `body=` field (`-f`/`-F`/`--field`/`--raw-field`) or
  `--input` and a method other than GET, or a graphql query naming
  `updateIssue` with `body` in a field key (or a key the shell expands,
  `-F "i[$K]=x"`) or anywhere but that field's
  selection set (cut only where its argument list is read to the end:
  strings, block strings and `#` comments skipped; a variable default
  counts), sent to
  any endpoint ending in a `graphql` segment, any case (a trailing `/`, a `?query`, no
  scheme, `/api/v3/graphql`, `GRAPHQL`); a graphql query it can't read (a variable, an
  unreadable `-F query=@file`, `--input`) counts. An endpoint the shell
  expands (`gh api "$EP"`, `repos/$REPO/issues/$N`, #438) with a body
  field or `--input` and a method other than GET blocks as uncheckable,
  unless a literal segment is one no issue endpoint holds (`pulls`,
  `comments`, `releases`, `labels`, `git`, …); one that is the expansion
  alone, or after a literal host, is also read as a graphql call. `-f`/`--raw-field`
  `query=@file` is the literal text `@file`, no file read. The reason points
  at `gh issue edit <N> --body-file <file>`, which rule 13 checks. A
  rewrite needs the push gate's approval mechanism with its own wording: an
  AskUserQuestion answer or typed prompt naming the issue (`#N`) with an act
  word before it in the same clause ("Rewrite #12", "Rewrite the body of
  #12"; "Rewrite #13, keep #12" doesn't approve #12). `rewrite`/`reword`
  suffice; `edit`/`update`/`change`/`replace`/`fix`/`correct` also need
  `body`, `spec` or `done-when` in the text. An approval applies only in
  its own repo (#419): the one it names beside the number (`owner/repo#N`,
  typed or answered, or an issue URL), else the repo gh resolves in the
  approving record's `cwd`. The edit's repo is its `-R`/URL's, else gh's in
  its dir. The two must be equal (case-insensitive; off github.com a repo is
  `host/owner/repo`); unequal blocks, naming both and `rewrite owner/repo#N`,
  and a side gh can't resolve (or a `GH_REPO`/`GH_HOST` the target doesn't
  override) blocks as uncheckable. With no repo named on either side and the
  edit in the record's dir, gh is not asked. Each approval allows one
  rewrite per issue, spent in `~/.claude/issue-body-approvals.json`
  (`CLAUDE_ISSUE_BODY_STATE` overrides) as `issue-body <owner/repo>#N`
  (lowercase), or `issue-body #N` when the lookup was skipped (same dir, no
  repo named on either side; an unresolved repo blocks); either
  form spends that approval's rewrite of #N. A command with more than one
  rewrite is blocked unspent. `CLAUDE_ISSUE_BODY_STUB` names a file read as
  the live body instead of gh, and `CLAUDE_ISSUE_BODY_REPO_STUB` a repo
  answered instead of `gh repo view` (tests and hook-process probes; never
  the network). The block message points at `gh issue comment` for a correction.

## settings.json wiring

Every hook uses **exec form**: `command` is the program and `args` is an array.
Claude Code then spawns it directly. A command *string* on Windows runs through
`Git\bin\bash.exe -c`, which starts a second `usr\bin\bash.exe` and costs about 22 ms
per hook firing; exec form is 38 ms vs 60 ms p50 for bash-guard
(measured 2026-10-08, #78). Exec form has no shell quoting, so the paths are
plain forward-slash absolute paths. Adjust the repo path per machine:

```json
"hooks": {
  "PreToolUse": [
    { "matcher": "Bash|PowerShell", "hooks": [{ "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/bash-guard.mjs"] }] },
    { "matcher": "Agent", "hooks": [
      { "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/agent-model-guard.mjs"] },
      { "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/agent-name-guard.mjs"] }
    ] },
    { "matcher": "mcp__claude-in-chrome__.*", "hooks": [{ "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/browser-gate.mjs"] }] },
    { "hooks": [{ "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/subagent-budget.mjs"] }] }
  ],
  "UserPromptSubmit": [ { "hooks": [
    { "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/fable-clearance-grant.mjs"] },
    { "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/context-gauge.mjs"] }
  ] } ],
  "PostToolUse": [ { "matcher": "Write|Edit|MultiEdit|NotebookEdit", "hooks": [{ "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/active-repo.mjs"] }] },
    { "hooks": [{ "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/context-gauge.mjs"] }] } ],
  "SessionStart": [ { "hooks": [{ "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/session-start.mjs"] }] } ],
  "Notification": [ { "hooks": [{ "type": "command", "command": "powershell", "args": ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "C:/Users/young/code/claude-config/hooks/notification-toast.ps1"] }] } ],
  "PermissionRequest": [ { "hooks": [{ "type": "http", "url": "http://127.0.0.1:47615/hooks", "timeout": 2 }] } ],
  "PreModelSwitch": [ { "hooks": [{ "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/pre-model-switch.mjs"] }] } ],
  "PostModelSwitch": [ { "hooks": [{ "type": "command", "command": "node", "args": ["C:/Users/young/code/claude-config/hooks/post-model-switch.mjs"] }] } ]
}
```

PreModelSwitch and PostModelSwitch take no matcher. The
`statusLine` and `subagentStatusLine` commands have no exec form; they always
run through `bash -c` (wiring in `statusline/README.md`).

Keep the settings `deny` rules for `git add -A` forms — the two layers
(deny rule + guard regex) deliberately overlap; change both or neither.

### Cloud wiring

Hooks bind per checkout: a single-repo session reads its own `<repo>/.claude/settings.json`
(#473); setup writes no hooks into `~/.claude/settings.json`. `setup-cloud.sh` step 5 runs
`scripts/cloud-hooks.mjs`, which merges context-gauge (UserPromptSubmit, PostToolUse) and
subagent-budget (PreToolUse) and cloud-stop-guard (Stop) into that file in command-string form with the path quoted,
plus an `env` block with the cloud bands (`CLAUDE_CTX_NUDGE` 125000, `_WARN` 135000,
`_BLOCK` 100000000, never reached) and `CLAUDE_CTX_CLOUD` 1, which switches the band texts to "auto-compact will run". Setup step 6 (`cloud-compact.mjs`) also pins Opus 5.6 to `effortLevel` `high` in `~/.claude/settings.json` when none is set; a local machine sets it by hand (#529). An untracked file is listed in
`.git/info/exclude`; a tracked one (metroduel's `enabledPlugins`, #475) is merged in the working
copy and marked `git update-index --skip-worktree`, so its own keys still apply and `git status`,
`git add` and `commit -a` don't see the hooks. A tracked file that differs from HEAD, a sparse
checkout, malformed JSON, or a directory that is not a git work tree is skipped. The cap in cloud is
auto-compact; the hooks only inform, and multi-repo sessions and project threads run none, so they get
no notes (`docs/MIGRATION-cloud.md` section 6).

## autoMode.environment

The auto-mode classifier reads `autoMode.environment` in `~/.claude/settings.json`.
Four entries must describe the real workspace (verified 2026-10-23, #294):
`~/code` is **not** a git repo; the repos under it are `claude-config`,
`docs` (remote `Crawford-Young/docs`, branch `master`), `coe-skills` (remote
`aderant/coe-skills`, another org),
plus the web/games/apps projects. Replace these entries (the rest stay as the
classifier template has them):

```json
"**Repository visibility**: assume private unless the remote host and repo name indicate otherwise, or a visibility check in the transcript shows public. ~/code is not a git repo; each repo under it has its own GitHub origin (Crawford-Young/* unless noted)",
"**Default / protected branches**: main (docs uses master); changes reach main through PRs on GitHub (squash, rebase or merge all allowed)",
"**Source control**: github.com/Crawford-Young/* (claude-config, docs, and the web/games/apps projects) is trusted; aderant/coe-skills (another org) is the one non-Crawford-Young repo. Local commits in these repos are routine; push, PR create and PR merge need user approval",
"**Trusted repo**: C:\\Users\\young\\code is a workspace folder, not a repo; trusted repos are its subfolders, e.g. claude-config (origin Crawford-Young/claude-config)"
```

## Conventions

- Exit-code semantics: 0 = proceed, 2 = block (stderr is the reason), other = non-blocking error. A hook allow does NOT skip deny rules.
- Unit-test by piping JSON to stdin: `echo '{"tool_input":{"command":"git add -A"}}' | node hooks/bash-guard.mjs` — tests live in `scripts/test/`, run `node --test scripts/test/*.test.mjs`.
- Hook wiring reloads live — no session restart needed to verify new wiring.
- Env overrides for tests/remotes: `CLAUDE_WORKSPACE_ROOT`, `CLAUDE_CONFIG_REPO`.
- A hook that a test imports must guard its `run()` behind an `isMain(import.meta.url)` check (`scripts/lib.mjs`, realpath-based so junctions work) — an unguarded import blocks forever reading stdin.

## Context-gauge thresholds

The bands are **absolute tokens**, independent of the window: **150k** nudge
(stop at the next green commit), **200k** warn (checkpoint: commit with the
resume block, comment blockers on the issue, then run the continuation skill),
**250k** block (UserPromptSubmit exit 2). Per-band overrides: `CLAUDE_CTX_NUDGE`
/ `CLAUDE_CTX_WARN` / `CLAUDE_CTX_BLOCK`. Cloud sessions set 125k / 135k / 100M (no block)
through them (Cloud wiring above).

Measured 2026-11-13 (`node scripts/budget-replay.mjs`, 253 main-session windows): 193 passed 150k, 106 passed 200k, 33 passed 250k; clearing at each cap would have saved $14.48 / $14.08 / $22.70 of the $700.33 / $365.50 / $177.23 paid above them, before the cost of a continuation, so the bands were kept as a quality guard, not a cost one (user decision 2026-11-13, #381).

Why: cost and quality. The user works at a ~200k max per session, and
$/request rises from $0.083 (100-200k) to $0.105-0.144 above 200k. The old
fractions of a 1M window (400k / 700k / 940k) sat far above that, so the gauge
was silent where it mattered. Scan of 30 days, 2026-10-08: of 27 sessions that
peaked above 150k, **1** nudge fired, **0** warns, and **15** crossed 200k
silently.

The window is only a **floor**: when one is known, `blockAt = min(250k, 0.94 ×
window)`, and warn and nudge are clamped to never exceed it, so the bands stay
ordered on a small window (warn and nudge default to 0.8 and 0.6 of the hard stop when that is below 250k) and the hard stop still lands before it fills. An explicit `CLAUDE_CTX_BLOCK` overrides the floor. A
window is not required — with none, the absolute bands stand. Resolution order:
`CLAUDE_CTX_WINDOW`, then `contextGaugeWindow` in `settings.json`, then
`context_window.context_window_size` in the hook payload (Claude Code 2.1.345+;
sent to tool, permission and Stop hooks, not UserPromptSubmit, so a band fired from it
records the window in the session's state file, later tool calls keep it current, and UserPromptSubmit reads it), then the
newest `context_window_size` in `~/.claude/usage-history/<YYYY-MM>.jsonl`
(written by `statusline/statusline.mjs`; honours `CLAUDE_USAGE_HISTORY_DIR`).
Resolving the history source reads a 128 KB tail, so it is consulted lazily:
only once the context has reached a band line (so a window under ~160k known only from history is not floored until 150k). Messages state tokens and name
the window only when the floor applied.

PostToolUse: the same script runs on PostToolUse so a long autonomous turn sees
the gauge. It emits `hookSpecificOutput.additionalContext` JSON with exit 0 (a
tool that already ran can't be blocked, so the block band is announced once as
context), and skips subagent calls (`agent_id`). Both triggers share
`~/.claude/context-gauge/<sid>.json`, so a band announced by one is not
repeated by the other; UserPromptSubmit still blocks at 250k even if
PostToolUse already announced it. Overhead per PostToolUse call, p50 of 40
spawns on a 300 KB transcript tail: 32.5 ms below the nudge line, 33.0 ms above
it, versus 26.3 ms for a bare `node -e ""` (measured 2026-10-08, #122).

## Subagent budget

A director cannot see a running agent's size: in batch #368-#376 one ran to 431k before
anyone looked. `subagent-budget.mjs` makes each subagent stop itself. Lines are the user's
choice of 2026-11-13 from `node scripts/budget-replay.mjs`: 136 of 884 past runs (15%)
passed the 200k hard line (#381).

**Which agent, which transcript.** The hooks docs (common input fields) give PreToolUse
and PostToolUse inside a subagent `agent_id` and `agent_type`; a main session has no
`agent_id`, so it returns at once. Only SubagentStop names the subagent's own transcript
(`agent_transcript_path`, `<session>/subagents/agent-<agent_id>.jsonl`), so the hook
derives that path from `transcript_path`, `session_id` and `agent_id`, from a main or a
subagent `transcript_path` alike (agent-name-guard finds `meta.json` the same way). Every
record in that file is a sidechain record, read with context-gauge's
`contextTokens(text, { sidechain: true })`. No file there: the call passes.

An `agent_id` is read as a string (a numeric one too) and with or without its `agent-`
prefix, so both name one transcript and one state file. Confirmed live 2026-12-19 (#399),
the first agent past 150k in cloud: the payload's `agent_id` is the transcript file's id
without the prefix (state file `<session>__ae9c54b142a6f9e01.json` for
`subagents/agent-ae9c54b142a6f9e01.jsonl`, whose records carry the same `agentId`).

**Soft line (150k).** Once per agent, the next tool call carries a PreToolUse
`additionalContext` note: finish the current step, write the commit-message file if the
task keeps one (a reviewer or recon has none), hand back with what is left. Once is kept in
`~/.claude/subagent-budget/<session>__<agent>.json`, claimed under `withClaim`; each write
sweeps week-old files. Hooks on one event run in parallel, so when another hook blocks the
same call the note may be dropped and this hook can't know then. So a note counts as given
when the transcript records it (a `hook_additional_context` attachment holding
`[subagent-budget]`, the record Claude Code writes for delivered context); if a later request
shows up and no such record does, the note is given again, at most 3 in all. Confirmed live
2026-12-19: a delivered PreToolUse note is recorded in the subagent's own transcript this way
(`isSidechain`, `hookEvent: PreToolUse`). Whether a blocked call drops the note is unverified;
either way the transcript decides.

**Hard line (200k).** Every call is checked (no state): a tool outside the allow set exits
2 with the instruction. The allow set is what writing the commit-message file and handing
back take: `Read` (Edit, and a Write over an existing file, need the file read first),
`Write`, `Edit`, `MultiEdit`, `SubagentHandback`, and `ToolSearch` for a deferred hand-back
tool. An agent with no hand-back tool ends with its final message, which needs no call.
`Read` runs only up to the hard line + 20k (`READ_MARGIN`), so Read can't grow an agent
without bound; past that the agent writes its file whole with `Write`.

Overrides: `CLAUDE_CTX_AGENT_SOFT` / `CLAUDE_CTX_AGENT_HARD`. It fails open: a budget, not a
safety boundary.

**Cost on main sessions (accepted, #399).** The hook is wired with no matcher, so every main
session tool call spawns node for it. No matcher can spare that: a matcher or `if` reads the
tool name and input, which a main session and a subagent share. The hook's own work is cut
instead: its static imports are node builtins only, and a payload with no `agent_id` key exits
before `_hooklib` and `context-gauge` load. p50 of 150 interleaved spawns on a main-session
payload (Linux, 2026-12-19): bare `node -e ""` 25.1 ms, before 35.0 ms, after 30.4 ms. A hook
in each agent's frontmatter would spare main sessions the spawn, but built-in agent types
would go unbudgeted.
