#!/usr/bin/env node
// cloud-stop-guard.mjs — Stop hook, cloud sessions only (#494). A cloud container is ephemeral:
// only what is pushed outlives it, so a session that stops with uncommitted tracked changes or
// unpushed commits on its `claude/...` branch loses that work. This blocks the stop once,
// naming what is unpushed, so the agent commits and pushes first.
//
// Acts only when CLAUDE_CTX_CLOUD is set (scripts/cloud-hooks.mjs sets it in the checkout's settings
// env, the same marker context-gauge reads), the cwd is a git checkout on a `claude/` branch, and:
//   * a tracked file has uncommitted changes (untracked files alone never block), or
//   * commits are not on the upstream, or with no upstream, commits are ahead of origin/main.
// `stop_hook_active: true` (a stop already continued by this hook) allows at once, so it never loops.
// Not registered for SubagentStop: subagents hand back to their parent, which owns the push.
// Every failure path fails open (see _hooklib.run).

import { spawnSync } from 'node:child_process';
import { isMain } from '../scripts/lib.mjs';
import { run } from './_hooklib.mjs';

const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

/** What is unpushed in `cwd` → a list of findings, empty when nothing is at risk. */
export function unpushed(cwd) {
  if (git(cwd, 'rev-parse', '--is-inside-work-tree').stdout?.trim() !== 'true') return [];
  const branch = git(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD').stdout?.trim();
  if (!branch?.startsWith('claude/')) return [];
  const found = [];
  const dirty = git(cwd, 'status', '--porcelain', '--untracked-files=no').stdout.split('\n').filter(Boolean);
  if (dirty.length) found.push(`${dirty.length} tracked file(s) with uncommitted changes (${dirty.slice(0, 5).map((l) => l.slice(3)).join(', ')}${dirty.length > 5 ? ', ...' : ''})`);
  const upstream = git(cwd, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}');
  const [base, label] = upstream.status === 0 ? [upstream.stdout.trim(), `its upstream ${upstream.stdout.trim()}`] : ['origin/main', 'origin/main (no upstream set)'];
  const ahead = git(cwd, 'rev-list', '--count', `${base}..HEAD`);
  const n = ahead.status === 0 ? Number(ahead.stdout.trim()) : 0;
  if (n > 0) found.push(`${n} commit(s) on ${branch} not pushed: ahead of ${label}`);
  return found;
}

export function main(payload) {
  if (!process.env.CLAUDE_CTX_CLOUD || payload?.stop_hook_active) return;
  const found = unpushed(payload?.cwd || process.cwd());
  if (!found.length) return;
  const reason = `Unpushed work would be lost when this cloud container ends: ${found.join('; ')}. Commit and \`git push -u origin <branch>\` before stopping.`;
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

// An imported module must not read stdin (the test suite may import this one).
if (isMain(import.meta.url)) {
  run('cloud-stop-guard', main);
}
