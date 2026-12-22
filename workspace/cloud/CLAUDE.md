# Cloud sessions

This session runs in an ephemeral cloud container, not on the Windows machine. This section wins over any rule below it. Rationale: `claude-config/docs/MIGRATION-cloud.md`.

- **Layout:** `~/code` links to the parent of the flat checkouts, so `~/code/...` paths resolve as written. A repo the session doesn't have is absent, not empty: attach it (`docs` holds the specs and plans), don't guess its contents.
- **Isolation:** the container is the worktree. Work on the session's assigned `claude/...` branch; skip `worktree.mjs` and `land.mjs`. Harness edits apply to sessions started after they merge.
- **Persistence and shipping:** only what is pushed outlives the container, so push freely. Any PR merges without asking once gates and CI are green and a fresh-context `reviewer` passed it (round 1 on opus for design, data model, dependency, API or auth). Read `cloud-company.md` before a migration. Ask before spending on the user's API keys or deleting user data or anything you didn't create; no private details in public repos. No hook checks this. Stage a hidden `.claude/settings.json` with `cloud-hooks.mjs --stage`.
- **GitHub:** `gh api` (REST) only: `gh pr`, `gh issue`, `gh search` and `gh project` are refused, so `board.mjs` fails.
- **Hands-on QA:** drive UI changes in the browser here before merging. The user can't open this localhost: give them the Vercel preview URL (web) or CI `web-build` artifact (games). What needs their machine (Tauri window, Roblox Studio, phone, Edge display, Blender, art or feel ride) is named in the PR as unchecked and doesn't hold the merge.
- **Gates run on Linux.** Windows-only notes below (Application Control, `taskkill`, winget paths, the `mongodb+srv` resolver) don't apply. `godot` and `just` are on PATH and LFS assets are pulled when a games repo is attached. A gate blocked by the network policy is reported as blocked with the host, never skipped or mocked.
- **Secrets:** there is no `.env.local`. Tests use their placeholder env; other work on a live database or with a third-party key stops and asks.
- **Dispatch:** a subagent can't spawn subagents here. Cross-repo work is a company of directors. Read `claude-config/skills/agent-factory/cloud-company.md` before directing or when briefed as a repo director.
- **Context:** `context-gauge` only informs: let auto-compact run, `/clear` only when done (`cloud-company.md`).
- **Messages to the user:** only a question nothing else answers, or a block only they can clear. No progress reports. Every PR number is a link.
