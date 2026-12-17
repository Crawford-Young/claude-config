---
name: reflect
description: Use when the user asks for a review, or once at batch or epic close — review the unit's evidence with the user and land agreed harness edits in place. Gathers every session window of the unit via reflect-gather.mjs (audit joined on the unit's session name).
disable-model-invocation: true
---

# Reflect

Run when the user asks, or once at batch or epic close (`directing.md` "Closing audit") — never after each merged PR. The user can decline.

## 1. Gather

```
node ~/code/claude-config/scripts/reflect-gather.mjs <session-name, or for a batch the director's name> [--issue <N> if the charge is not an issue, epic or PR] --repo <path> [--repo <path>...] [--since <YYYY-MM-DD> if the director name was reused across batches: the batch's first day]
```

One payload: `audit.mjs --session <session-name> --with-agents` over every window carrying the unit's charge, legacy forms included (cost, depth, agents, skill reads, hook blocks), plus every agent run under those windows, each under its own charge (a batch director's issue agents), each repo's commits since the first window, and the open `debt` issues naming a file those commits touched. Name each debt issue to the user as a candidate for the next wave, so filed debt gets picked up instead of rotting. A window never named is invisible to it: say so instead of guessing. Add the issue thread (`gh issue view N --comments`) for wrong assumptions logged mid-unit.

## 2. Answer four questions

1. **What cost us time?**
2. **What nearly shipped wrong?**
3. **What should become a rule?**
4. **What can we trial without?** Name one `uplift` harness line (`harness-editing`) this batch never needed, never a hook-enforced rule or a limit on an irreversible or outward-facing action, and run the next batch without it (say so in the continuation block). Restore it only if that batch hits the failure it names, because a rule never ablated is never shown to earn its tokens (#494, "building effective agents").

**Evidence or delete:** every bullet cites a transcript (session id + what happened), an audit row, or a commit SHA. A bullet without one is dropped, not softened. An empty answer is fine.

## 3. Dialogue

Present the answers, then ask what the user saw that you missed. Don't finalize until they've had a real chance to respond.

## 4. Edit the harness in place

Apply agreed edits with the Edit tool, showing each diff. Place each per the `harness-editing` ladder. Every addition names a deletion candidate.

- A new rule is one imperative line naming its reason. Where the reason depends on posture, domain or version, carry that condition into the line, else it reads as a false standing claim. The incident goes to `docs/harness-evolution/archive/rule-history.md` (date + one line).
- Recurrence despite a rule means prune or mechanize (a hook with a test), never restate louder.
- Routing surprises go to `agents/ROUTING.md` as a dated one-liner.
- claude-config edits land live on the main checkout and commit via `git-ops` (`land.mjs`).

No ledger: the commits and the issue thread are the record. Then Read `~/code/claude-config/skills/continuation/SKILL.md` and print its paste-ready block.
