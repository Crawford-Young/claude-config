# Claude article digest

Read 2026-12-17. Grep before fetching; reread only if the takeaway bears on the change or the article was updated. Outcome: `→` acted on, `already:`, `conflict:`, `skip:`. (#N) = claude-config PR or issue under #494.

## Cost & context
- [maximizing-session-value](https://claude.com/resources/articles/maximizing-the-value-of-your-claude-code-sessions) · undated · Cache lives 1h (5m on API key); /model, /effort, /compact bust it; rewind beats compact · already: ROUTING.md; → ROUTING cache TTL (#498)
- [opus-5-5-more-context](https://claude.com/resources/articles/claude-opus-5-5-built-for-coding-sessions-that-use-more-context) · 2026 · Cache reads dominate cost; pick model up front, compact before breaks, 1h cache · → none yet: cost re-read 2026-12-18
- [session-management-1m-context](https://claude.com/resources/articles/using-claude-code-session-management-and-1m-context) · undated · Per turn: continue, rewind, clear, compact or subagent; new task, new session · already: CLAUDE.md Context; context-gauge
- [model-and-effort-level](https://claude.com/resources/articles/claude-model-and-effort-level-in-claude-code) · undated · Default effort; more effort if steps skipped, bigger model if wrong · conflict: ROUTING.md (high pin, owner ruling)
- [cost-visibility-and-control](https://claude.com/resources/articles/a-guide-to-cost-visibility-and-control-in-claude) · undated · Judge cost per outcome; match model to work; advisor tool · already: audit.mjs; cost per PR → #492
- [token-saving-updates](https://claude.com/resources/articles/token-saving-updates) · 2025-02 · API caching and tool-use features, 3.7 era · skip: API features, stale
- [context-management](https://claude.com/resources/articles/context-management) · 2025-09 · Platform API context editing plus memory tool · skip: API feature, stale
- [effective-context-engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) · 2025 · Context rot; fight with compaction, notes, subagents · already: cloud-company.md
- [harnessing-claudes-intelligence](https://claude.com/resources/articles/harnessing-claudes-intelligence) · undated · Strip harness assumptions as models improve; keep prompts cache-stable; no mid-session model switch · already: CLAUDE.md Context rule
- [auto-model-router](https://claude.com/resources/articles/auto-model-router) · 2026-12 · Auto picks model per chat; Enterprise only · skip: Enterprise chat, not Claude Code
- [components-of-agent-memory](https://www.anthropic.com/research/components-of-agent-memory) · undated · Dreaming re-checks memory notes against transcripts · skip: we keep no agent memory
- [memory](https://claude.com/resources/articles/memory) · 2025-10 · Claude app memory feature · skip: consumer app feature

## Multi-agent & subagents
- [when-to-fold-subagents](https://claude.com/resources/articles/building-agents-when-to-fold-subagents-into-your-main-agent-loop) · undated · One agent plus skills often beats subagents; split only for context bloat or parallelism · conflict: ROUTING.md roster
- [building-multi-agent-systems](https://claude.com/resources/articles/building-multi-agent-systems-when-and-how-to-use-them) · undated · Multi-agent costs 3-10x tokens; split by context not role; tester chains are telephone · → ab pair arm (#505)
- [multi-agent-coordination-patterns](https://claude.com/resources/articles/multi-agent-coordination-patterns) · undated · Generator-verifier needs criteria and an iteration cap · → ROUTING.md review-round cap (#495)
- [common-workflow-patterns](https://claude.com/resources/articles/common-workflow-patterns-for-ai-agents-and-when-to-use-them) · undated · Sequential, parallel, evaluator-optimizer, routing, orchestrator-workers; start simple · skip: generic
- [multi-agent-research-system](https://www.anthropic.com/research/multi-agent-research-system) · 2025 · ~15x chat tokens; briefs need objective, format, tools, bounds · already: agent-factory
- [multiagent-systems](https://www.anthropic.com/research/multiagent-systems) · undated · Flat swarms stumbled and fought; hierarchical tool-call style worked · already: strict hierarchy, cloud-company.md
- [multi-agent-governance](https://www.anthropic.com/research/multi-agent-governance) · undated · Rule proliferation and collisions; make rule creation costly · → harness-editing (#498)
- [agent-view](https://claude.com/resources/articles/agent-view-in-claude-code) · undated · claude agents, /bg, claude --bg manage parallel sessions · already: agent-factory
- [dynamic-workflows](https://claude.com/resources/articles/introducing-dynamic-workflows-in-claude-code) · undated · Scripted fan-out to many subagents; token heavy · already: agent-factory/SKILL.md opt-in; skip: double-confirm tweak
- [building-always-on-agents](https://claude.com/resources/articles/building-always-on-agents) · undated · Event inbox, timers, memory, permissions, outbox as primitives · already: triggers, subscribe_pr_activity
- [long-running-claude](https://www.anthropic.com/research/long-running-claude) · undated · Multi-day science coding with progress file, test oracle, CLAUDE.md plan · already: commit-body resume state
- [effective-harnesses-long-running](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) · 2025 · Initializer plus coder, progress file, failing-check feature list, git as handoff · already: issue spec, commit-body Next:
- [harness-design-long-running-apps](https://www.anthropic.com/research/harness-design-long-running-apps) · undated · Evaluator split pays; ablate harness components one at a time · → reflect skill ablation (#498)
- [how-block-orchestrates](https://claude.com/resources/articles/how-block-orchestrates-claude-fable-across-thousands-of-pull-requests) · undated · Frontier plans, cheaper models edit; model x effort grid · already: ROUTING.md
- [how-coderabbit-orchestration](https://claude.com/resources/articles/how-coderabbit-used-claude-to-build-an-agent-orchestration-system) · undated · Plan and surface assumptions first; use cheaper tier when eval holds · already: plan, ROUTING.md
- [routines](https://claude.com/resources/articles/introducing-routines-in-claude-code) · undated · Saved prompt fires on schedule, API or GitHub event; daily caps · → weekly hygiene scheduled task (#498)

## Review & verification
- [building-verification-loops](https://claude.com/resources/articles/building-verification-loops-in-claude-code-with-skills) · undated · Encode checks as skills; chaining raises tokens · already: qa, agents/reviewer.md
- [how-anthropic-secures-sdlc](https://claude.com/resources/articles/how-anthropic-secures-its-ai-native-software-development-lifecycle) · undated · Risk-tiered review; shadow-run new AI reviewers; sample · → ab reviewer miss-rate eval (#501)
- [how-teams-evaluate-models](https://claude.com/resources/articles/how-teams-evaluate-new-models) · 2026-12 · Evals from real work; count misses and false alarms · → ab reviewer eval (#501)
- [demystifying-evals](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) · undated · Grade outcome not path; several trials; mix code, model, human graders · already: ab
- [code-review](https://claude.com/resources/articles/code-review) · undated · Multi-agent PR review, $15-25 each · skip: costs more than reviewer agent
- [code-review-ga](https://claude.com/resources/articles/code-review-is-now-generally-available) · undated · Quick/Standard/Deep modes per repo, 6-10 min GitHub App · skip: paid app, Team plan
- [preview-review-merge](https://claude.com/resources/articles/preview-review-and-merge-with-claude-code) · undated · Desktop preview, Review code button, PR auto-fix and auto-merge · already: cloud-company.md director merges
- [artifacts-in-claude-code](https://claude.com/resources/articles/artifacts-in-claude-code) · 2026-12 · Live shareable pages such as PR walkthroughs; beta Team/Enterprise · → held-PR review brief (#498)
- [claude-code-team-artifacts](https://claude.com/resources/articles/how-the-claude-code-team-uses-artifacts) · 2026-12 · Ephemeral versus living artifacts · → held-PR review brief (#498)
- [improving-skill-creator](https://claude.com/resources/articles/improving-skill-creator-test-measure-and-refine-agent-skills) · undated · Split uplift from preference skills; drop a skill the base model passes without · → reflect skill Q4 (#498)
- [property-based-testing](https://www.anthropic.com/research/property-based-testing) · undated · Agent-written Hypothesis tests found real PyPI bugs · skip: low yield for us (#494 out of scope)

## Skills & hooks
- [how-to-configure-hooks](https://claude.com/resources/articles/how-to-configure-hooks) · undated · Eight hook events; we lacked a Stop hook · → cloud-stop-guard.mjs (#495)
- [subagents-in-claude-code](https://claude.com/resources/articles/subagents-in-claude-code) · undated · Fresh context; Stop hook with stop_hook_active guard blocks until done · → cloud-stop-guard.mjs (#495)
- [steering-claude-code](https://claude.com/resources/articles/steering-claude-code-skills-hooks-rules-subagents-and-more) · undated · Place each rule by fit; CLAUDE.md under 200 lines; hooks for deterministic · already: rules/, hooks/, index-only skills
- [claude-code-plugins](https://claude.com/resources/articles/claude-code-plugins) · undated · Plugins bundle commands, agents, hooks, MCP; toggle off · skip: skills already index-only
- [claude-code-mods](https://claude.com/resources/articles/claude-code-mods) · undated · TypeScript hook functions shipped in plugins · skip: local hooks suffice
- [claude-code-best-practices](https://www.anthropic.com/research/claude-code-best-practices) · 2025 · Basics · skip: stale
- [complete-guide-to-skills](https://claude.com/resources/articles/complete-guide-to-building-skills-for-claude) · undated · Landing page for a PDF skills guide, almost · skip: no content
- [how-warp-self-improving](https://claude.com/resources/articles/how-warp-builds-self-improving-agents-on-claude) · undated · Base skill plus scheduled improver; write principles with the why · already: reflect, ROUTING because-clauses
- [onboarding-like-new-developer](https://claude.com/resources/articles/onboarding-claude-code-like-a-new-developer-lessons-from-17-years-of-development) · undated · AI context in its own repo; skills hold expertise · already: claude-config, skills/INDEX.md
- [how-claude-code-large-codebases](https://claude.com/resources/articles/how-claude-code-works-in-large-codebases-best-practices-and-where-to-start) · undated · Review config every 3-6 months and after model releases · already: verified: tags, reflect skill
- [writing-tools-for-agents](https://www.anthropic.com/research/writing-tools-for-agents) · 2025 · Namespaced tools, token-efficient responses, tool evals · skip: we write scripts not MCP
- [advanced-tool-use](https://www.anthropic.com/research/advanced-tool-use) · 2025 · Tool search, programmatic tool calling, tool-use examples · skip: API features

## CI & testing
- [agentic-coding-straining-ci](https://claude.com/resources/articles/agentic-coding-is-straining-ci-heres-how-we-scaled-test-impact-analysis-at-anthropic) · undated · CI grew 25x; deterministic test selection for agent self-checks · → qa.mjs --changed (#498)
- [ai-ci-cd-on-call](https://claude.com/resources/articles/ai-ci-cd-on-call) · undated · On-call agent: skill file, lessons.md, read-only triage, fixes as PRs · already: reflect
- [ai-native-sdlc-playbook](https://claude.com/resources/articles/the-ai-native-sdlc-playbook) · undated · Each stage commits a readable artifact; hooks gate approvals · already: issue spec, held PR classes
- [path-to-ai-native-sdlc](https://claude.com/resources/articles/the-path-to-an-ai-native-sdlc-where-and-how-to-start) · 2026-12 · Fix the longest-waiting stage; track lead time and revert rate · already: cost per PR → #492
- [running-ai-native-eng-org](https://claude.com/resources/articles/running-an-ai-native-engineering-org) · undated · Humans review where expertise matters; re-tune trust per model · already: held PR classes, verified: tags

## Models & launches
- [claude-opus-5](https://www.anthropic.com/news/claude-opus-5) · undated · Opus 5 at half Fable price; Fast mode · skip: stale vs Opus 5.5
- [claude-fable-5-mythos-5](https://www.anthropic.com/news/claude-fable-5-mythos-5) · undated · Fable 5 $10/$50 per M; classifier fallback on cyber and bio · already: CLAUDE.md Security
- [claude-models-explained](https://claude.com/resources/articles/claude-models-explained-choosing-the-best-model-for-your-use-case) · undated · Start capable, tune effort; advisor: Sonnet+Fable within 10% at 63% price · conflict: ROUTING default sonnet; advisor unverified
- [jetbrains-fable-5](https://claude.com/resources/articles/how-jetbrains-evaluates-and-deploys-claude-fable-5) · undated · Private evals; Fable uses fewer steps so cost · skip: supports existing practice
- [cognition-fable-5](https://claude.com/resources/articles/working-at-the-frontier-how-cognition-trusts-claude-fable-5-to-work-through-the-night) · undated · Cognition dogfoods a day; Fable stays on task · skip: anecdote
- [field-guide-fable-unknowns](https://claude.com/resources/articles/a-field-guide-to-claude-fable-finding-your-unknowns) · undated · Fable quality limited by surfaced unknowns · already: plan; skip: adds tokens
- [product-dev-agentic-era](https://claude.com/resources/articles/product-development-in-the-agentic-era) · 2026-12 · PM account of building Managed Agents products · skip: not harness-relevant
- [ai-assistance-coding-skills](https://www.anthropic.com/research/AI-assistance-coding-skills) · undated · Study: full delegation scored worst on comprehension · skip: no learning goal

## Product features & security
- [claude-code-on-the-web](https://claude.com/resources/articles/claude-code-on-the-web) · 2026-09 · Cloud sessions beta then GA · already: CLAUDE.md Cloud sessions
- [claude-code-remote-mcp](https://claude.com/resources/articles/claude-code-remote-mcp) · undated · Remote MCP servers with OAuth · skip: we use gh api
- [run-sessions-own-compute](https://claude.com/resources/articles/run-claude-code-sessions-on-your-own-compute) · 2026 · Self-hosted runners, Team/Enterprise only · skip: plan-gated
- [auto-mode-default](https://claude.com/resources/articles/auto-mode-default-in-claude-code) · 2026-10 · Classifier replaces prompts; manual fallback after 3 blocks · skip: stall risk; revisit (#494)
- [claude-code-auto-mode](https://www.anthropic.com/research/claude-code-auto-mode) · undated · Users accept 93% of permission prompts · skip: permissions topic
- [claude-code-sandboxing](https://www.anthropic.com/research/claude-code-sandboxing) · 2025 · Sandboxing cut permission prompts 84% · skip: not needed
- [beyond-permission-prompts](https://claude.com/resources/articles/beyond-permission-prompts-making-claude-code-more-secure-and-autonomous) · undated · Page returned empty bullets only · skip: empty page
