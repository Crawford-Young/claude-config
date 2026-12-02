# Cloud sessions

This session runs in an ephemeral cloud container (claude.ai/code), not on the Windows machine. Where this section and a rule below it disagree, this section wins. `claude-config/setup-cloud.sh` generated this file; rationale in `claude-config/docs/MIGRATION-cloud.md`.

- **Layout:** repos are checked out flat, side by side, and `~/code` links to their parent, so `~/code/claude-config/...` and `~/code/docs/...` resolve as written. A repo the session doesn't have is absent, not empty: attach it (`docs` holds the specs and plans), don't guess its contents.
- **Isolation:** the container is the worktree. Work on the session's assigned `claude/...` branch; skip `worktree.mjs` and `land.mjs`. Harness edits take effect in sessions started after they merge to `main`.
- **Persistence:** only what is pushed outlives the container. Pushing the session branch is the checkpoint, so it needs no approval; PR create and PR merge still need the user's explicit approval. No hook enforces this here.
- **GitHub:** `gh api` (REST) only. `gh pr`, `gh issue`, `gh search` and `gh project` are refused, so `board.mjs` and the session-start issue list don't run.
- **Hands-on QA:** the user can't open this container's localhost. Push, then hand them the branch's Vercel preview URL (web) or the CI `web-build` artifact (games), and say plainly when a pass needs their own machine: a Tauri window, a phone, the Edge display, Blender, an art or feel ride.
- **Gates run on Linux.** Windows-only notes below (Application Control, `taskkill`, winget paths, the `mongodb+srv` resolver) don't apply. `godot` and `just` are on PATH and LFS assets are pulled when a games repo is attached. A gate blocked by the network policy is reported as blocked with the host, never skipped or mocked.
- **Secrets:** there is no `.env.local`. Tests run on the placeholder env they already inject; work that needs a live database or third-party key stops and asks.
- **Dispatch:** a subagent can't spawn subagents here. A ticket batch fans out as cloud sessions, one per issue, each on its own branch.
