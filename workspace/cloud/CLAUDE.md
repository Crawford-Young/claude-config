# Cloud sessions

This session runs in an ephemeral cloud container, not on the Windows machine. Where this section and a rule below it disagree, this section wins. `claude-config/setup-cloud.sh` generated this file; rationale in `claude-config/docs/MIGRATION-cloud.md`.

- **Layout:** `~/code` links to the parent of the flat checkouts, so `~/code/...` paths resolve as written. A repo the session doesn't have is absent, not empty: attach it (`docs` holds the specs and plans), don't guess its contents.
- **Isolation:** the container is the worktree. Work on the session's assigned `claude/...` branch; skip `worktree.mjs` and `land.mjs`. Harness edits apply to sessions started after they merge.
- **Persistence and shipping:** only what is pushed outlives the container, so push the session branch freely. A PR merges without asking once gates and CI are green and a fresh-context `reviewer` passed it, unless it is in a held class (design, data model, new dependency or public API, auth/payments/secrets, beyond Done-when): those stay open for the user. No hook enforces this here.
- **GitHub:** `gh api` (REST) only: `gh pr`, `gh issue`, `gh search` and `gh project` are refused, so `board.mjs` and the session-start issue list don't run.
- **Hands-on QA:** the user can't open this container's localhost. Push, then hand them the branch's Vercel preview URL (web) or the CI `web-build` artifact (games), and say plainly when a pass needs their own machine: a Tauri window, a phone, the Edge display, Blender, an art or feel ride.
- **Gates run on Linux.** Windows-only notes below (Application Control, `taskkill`, winget paths, the `mongodb+srv` resolver) don't apply. `godot` and `just` are on PATH and LFS assets are pulled when a games repo is attached. A gate blocked by the network policy is reported as blocked with the host, never skipped or mocked.
- **Secrets:** there is no `.env.local`. Tests use their placeholder env; work needing a live database or third-party key stops and asks.
- **Dispatch:** a subagent can't spawn subagents here. Cross-repo work is a company: one director, one repo-director session per repo, workers under each. Read `claude-config/skills/agent-factory/cloud-company.md` before directing or when briefed as a repo director.
- **Context:** single-repo sessions run `context-gauge`: at 250k a director hands off (`cloud-company.md`); never past 300k.
- **Messages to the user:** only a question nothing else answers, a held PR, or a block only they can clear. No progress reports. Every PR number shown is a link.
