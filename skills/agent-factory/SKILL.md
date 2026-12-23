---
name: agent-factory
description: Use when executing a multi-task plan or issue, deciding whether to spawn a subagent, choosing a model for a dispatch, or proposing a Workflow fan-out. Carries the spawn posture, the dispatch template, and model routing.
disable-model-invocation: true
---

# Agent Factory

Orchestration for multi-task work. Trust the models: dispatch when it helps, keep briefs short and pointed, judge results by gates.

## Choosing a lane

The deciding question: who holds the plan? (Source: https://code.claude.com/docs/en/agents.md, lane comparison.)

| Lane | Who holds the plan | Shape | Status |
|---|---|---|---|
| subagent | Claude, turn by turn | results return to the caller | GA |
| Workflow | the script | results live in script variables; dozens to hundreds of agents | user opt-in |
| agent view (`claude agents`) | you | independent background sessions | research preview, on by default |
| cloud session / routine | you, or a schedule | unattended session on Anthropic infra (`claude --cloud`, `/schedule`) | research preview |

## Spawn posture

- **Orchestrator (main session):** dispatch readily — but sweep effort on the current model first (raise your own effort/thinking level before reaching for a child). Dispatch pays off when (a) the pieces are independent, ideally more than one context window each, or (b) there's a long cost tail on routine work. Parallel-safe clusters, cross-repo work, and gate-heavy tasks are cheaper in a child than in your own context. Small docs/config tasks (≤2 files) run inline.
- **The company model (#360):** one director; every other worker is an agent that some agent spawned, in one of three lanes: an in-session subagent (fg or bg), an agent-view `claude --bg -n <name>` session, or a cloud session/routine. There is no fixed ladder: any agent spawns whatever roles it needs, within the depth limit, and the role is a free label the spawner picks. Inline is still the default; spawn only when the task exceeds what you can do well (missing tools/skills, context blowout, real parallelism). Questions bubble up to the director, because AskUserQuestion is absent in subagents, with agent teams on or off (#272 probes). The user can open any running agent from the panel under the prompt and message it.
- **Depth limit:** the harness sets `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=5` in `~/.claude/settings.json` (platform default 3; #272), room for five nested spawns — at the wall a subagent loses the `Agent` tool outright, and a `fork` keeps it listed but the call errors, so no lane spawns past the wall. Depth is about nesting, not foreground vs background, and an agent cannot observe its own current depth from inside itself.
- **No self-verification:** a reviewer (or any agent) must not judge or validate its own prior output — that's a fresh-context subagent's job. Objective gates the orchestrator can run itself (tests, lint, typecheck — read by exit line) are unaffected.
- **Worktree isolation** (`isolation: "worktree"`) when parallel children mutate files — disjoint file sets required; a shared registry (`harness-map.json`) gets one owner per wave, and other children report their map changes as `ISSUE:` lines because parallel map edits conflict at integration.
- **Workflow tool** for enumeration-shaped fan-outs (consumer sweeps, adversarial verify rounds, migrations over a file list). User opt-in: propose it in one line (agent count, rough cost), wait for the go.

### Spawning from inside an agent

Every agent definition points here. Any agent may spawn the roles it needs, within the depth limit and any delegation cap its definition or its brief sets. First confirm `Agent` is in your tool list — absent → report `NEEDS_CONTEXT: no Agent tool in this dispatch`, do not plan around it. Spawn only when the situation genuinely calls for it (missing tools, context blowout, real parallelism); name each spawn per Agent names below and pick its model per Model routing; brief it with the Dispatch template. Questions for the user go up as `NEEDS_CONTEXT:` lines, since only the director asks.

### Agent names

Agent teams are off since 2026-10-16 (#272, user decision): a named Agent call is a plain subagent, its name kept in its `meta.json`, and names nest. SendMessage by name still resumes a finished agent, bounded by the resume rule under Dispatch template.

- Name every spawn `<role>_<kind>_<target>` (kind: repo | epic | issue | pr | topic), built by `node ~/code/claude-config/scripts/session-name.mjs <role> <kind> <target…>` (e.g. `impl_issue_strate-16`), because audit and reflect group spend by the charge (the name minus its role). The grammar's one authority is the header of `scripts/lib.mjs`. In the subagent lane the name goes in `name`, else `description`; a `--bg` session takes it as `-n`.
- `agent-name-guard.mjs` acts only in company context: the main session under a title in the grammar (or a legacy `director-*`), or a subagent whose name, else description, is a new-grammar name, a legacy tree name, or a legacy typed name with a role. There it blocks a spawn without a lowercase new-grammar name (a legacy tree name with a worker passes, for in-flight batches); elsewhere every spawn passes.
- A re-dispatch on a role already used picks a new role label (`review-2`), so the name you dispatch is the name you address.
- Fable clearance is hook-enforced on every lane — subagents (Agent tool, `agent-model-guard.mjs`), `/model` switches (`pre-model-switch.mjs`), and shell-launched sessions (`claude -p`/`--bg`/`agents --model fable`, `bash-guard.mjs`) — all spending the same single-use marker and writing the same dispatch log.

## Model routing

Roster: `implementer`, `implementer-opus`, `reviewer`, `recon`, plus the unit tier (#385): `unit` owns one whole issue and spawns `tester` → implementer → `reviewer` (director's side: `directing.md`). The pick per situation lives in [`agents/ROUTING.md`](../../agents/ROUTING.md), the measured source: read its table before dispatching. Fable is usage-billed and hook-gated (per-run user clearance, `FABLE OK`).

Set `model:` explicitly on every dispatch of a type without a frontmatter default (hook-enforced). Any brief, any model: omit "verify your work" scaffolding (over-verification — the harness's verifier is a fresh-context subagent regardless of which model wrote the brief); add one scope line that fixes the file boundary (parallel safety) and fixes what's broken inside it; cap delegation explicitly when the dispatched type carries the `Agent` tool.

## Dispatch template

Dynamic fields only — role, standards, and the ISSUE/NEEDS_CONTEXT contract live in the agent definition:

```
Goal:           <what to produce and why — one sentence>
Scope:          <exact files/dirs — end with: "if the constraint blocks the correct fix, report NEEDS_CONTEXT">
Prior context:  <what's been tried or ruled out; cite verified file:line for any premise the brief asserts>
Output format:  <diff, report, file list>
Constraints:    <task-specific only — omit if none>
```

### Report shape

Every dispatch's `Output format` inherits this shape by default — the brief's own Output format still decides what fills RESULT:

- `RESULT:` the deliverable, or a pointer to it
- `NOT CHECKED:` what was skipped, read only in excerpt, or unverifiable — required; "none" if none; goes before RESULT when RESULT is long
- `CONFIDENCE:` high/medium/low, one clause why
- `CONTRADICTIONS:` file:line pairs only, both sides actually read — else "none"
- `ISSUE:` / `NEEDS_CONTEXT:` — existing conventions, unchanged
- Evidence contract: every claim carries the command that proved it, or is marked `unverified`; ≤5 bullets unless the brief asks for more.

- Never restate brief contents in dispatch prose — point at the brief.
- No commit steps in implementer briefs — the orchestrator owns git.
- A component-library brief names the `release` skill's gates (lint, typecheck, test, e2e/axe, build, Storybook build) (in cloud, run once per `cloud-company.md`, not by the worker) and the repo's README + wave-row DoD — a unit-gates-only brief let both slip to ship time (bcb08c8, strate#105).
- Every brief names the agent's own scratch subfolder (`<scratchpad>/<agent-name>/`, or `<scratchpad>/<artifact-slug>/` for Artifact working copies), and the agent writes and deletes only inside it, because agents share the session scratchpad and nothing of theirs belongs in a repo or `~/code`.
- Verify any agent report you act on — reviewer finding or subagent status — against source first, because an agent's report can describe a file state that has since changed; when a reviewer contests an implementer's empirical claim, re-run the experiment — neither report is authority.
- Dispatch a reviewer only after the implementer it reviews has handed back, because a tree read mid-edit gives a false red-gates verdict (strate-18).
- One concern per brief, because a multi-concern agent outgrows its context (an agent that ran to 434k tokens, #381).
- Fixable failure → message the SAME agent with the review's listed items only, never new scope, and only while it is under 5 minutes idle and under 150k handed back; else fresh dispatch with a new role label (`impl-2`), because 167 of 187 idle wakes were resumes rewriting cache ($132.34) and 228 of 884 runs passed 150k. Capability-shaped failure → escalate the model, fresh dispatch.
- A run reported over the line (soft 150k, hard 200k) is stopped with TaskStop, its disk state committed, the rest split to a new brief, because impl-2_issue_claude-config-368 ran from 323k to 431k after the user flagged it.

## Issue execution

The issue's Done-when is the source of truth; each green step is a commit whose body carries the resume block (`What:` / `Verified:` / `Next:` / `Ruled out:`). Deviations and wrong assumptions go on the issue as comments when they happen. Dispatches run in the background — keep working while children are in flight, and only block when the next task genuinely depends on a still-pending result. When the user asks, or once at batch or epic close, Read `~/code/claude-config/skills/reflect/SKILL.md` and run it.
