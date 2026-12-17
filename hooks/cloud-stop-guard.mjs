#!/usr/bin/env node
// cloud-stop-guard.mjs — Stop hook, cloud sessions only (#494). A cloud container is ephemeral:
// only what is pushed outlives it, so a session that stops with uncommitted work or unpushed
// commits on its `claude/...` branch loses that work. This blocks the stop once, naming what is
// unpushed, so the agent commits and pushes first.
//
// Acts only when CLAUDE_CTX_CLOUD is set (scripts/cloud-hooks.mjs sets it in the checkout's settings
// env, the same marker context-gauge reads), the cwd is a git checkout on a `claude/` branch, and:
//   * the work tree is dirty: tracked changes or untracked files (a new file never added is the
//     main way work gets lost; gitignored and info/exclude'd files, like the wired
//     .claude/settings.json, are already filtered by git), or
//   * a commit is on no remote (`git rev-list HEAD --not --remotes`): pushed means on any remote,
//     with or without -u, whatever the upstream or origin/main is.
// `stop_hook_active: true` (a stop already continued by this hook) allows at once, so it never loops,
// and so does a payload with `agent_id` (a subagent). Not registered for SubagentStop either: subagents
// hand back to their parent, which owns the push. Detached HEAD allows. Every git call has a 5 s
// timeout; a timeout or error fails open, as does every other failure path (see _hooklib.run).

import { spawnSync } from 'node:child_process';
import { isMain } from '../scripts/lib.mjs';
import { run } from './_hooklib.mjs';

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['--no-optional-locks', '-C', cwd, ...args], { encoding: 'utf8', timeout: 5000 });
  if (r.error || r.status !== 0) throw r.error ?? new Error(`git ${args[0]} exited ${r.status}`);
  return r.stdout;
};

const list = (names) => `${names.slice(0, 10).join(', ')}${names.length > 10 ? ', ...' : ''}`;

/** What is unpushed in `cwd` → a list of findings, empty when nothing is at risk. Throws on a git failure. */
export function unpushed(cwd) {
  if (git(cwd, 'rev-parse', '--is-inside-work-tree').trim() !== 'true') return [];
  let branch;
  try {
    branch = git(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD').trim();
  } catch {
    return []; // detached HEAD
  }
  if (!branch.startsWith('claude/')) return [];
  const found = [];
  const lines = git(cwd, 'status', '--porcelain').split('\n').filter(Boolean);
  const untracked = lines.filter((l) => l.startsWith('??')).map((l) => l.slice(3));
  const tracked = lines.filter((l) => !l.startsWith('??')).map((l) => l.slice(3));
  if (tracked.length) found.push(`${tracked.length} tracked file(s) with uncommitted changes (${list(tracked)})`);
  if (untracked.length) found.push(`${untracked.length} untracked file(s) never added (${list(untracked)})`);
  const n = Number(git(cwd, 'rev-list', '--count', 'HEAD', '--not', '--remotes').trim());
  if (n > 0) found.push(`${n} commit(s) on ${branch} not pushed to any remote`);
  return found;
}

export function main(payload) {
  if (!process.env.CLAUDE_CTX_CLOUD || payload?.stop_hook_active || payload?.agent_id) return;
  const found = unpushed(payload?.cwd || process.cwd());
  if (!found.length) return;
  const reason = `Unpushed work would be lost when this cloud container ends: ${found.join('; ')}. Commit and \`git push -u origin <branch>\` before stopping.`;
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

// An imported module must not read stdin (the test suite may import this one).
if (isMain(import.meta.url)) {
  run('cloud-stop-guard', main);
}
