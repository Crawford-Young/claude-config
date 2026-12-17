// node --test scripts/test/cloud-stop-guard.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHarness, tempDir } from './_spawn.mjs';

const HOOK = fileURLToPath(new URL('../../hooks/cloud-stop-guard.mjs', import.meta.url));
const CLOUD = { CLAUDE_CTX_CLOUD: '1' };

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

/** A clone of a bare origin on main, switched to `branch`, with one tracked file. */
function fixture(branch = 'claude/work') {
  const root = tempDir('cloud-stop-guard-');
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, work);
  writeFileSync(join(work, 'a.txt'), 'a\n');
  git(work, 'add', 'a.txt');
  git(work, 'commit', '-qm', 'init');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  git(work, 'fetch', '-q', 'origin');
  git(work, 'checkout', '-q', '-b', branch);
  return { root, work };
}

const stop = (cwd, { env = CLOUD, extra = {} } = {}) => {
  const r = spawnHarness(HOOK, [], { cwd, env, input: JSON.stringify({ hook_event_name: 'Stop', cwd, ...extra }) });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};

const blocked = (r) => {
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.decision, 'block');
  return out.reason;
};
const allowed = (r) => {
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), '');
};

test('clean checkout, pushed upstream: allow', () => {
  const { work } = fixture();
  git(work, 'push', '-q', '-u', 'origin', 'claude/work');
  allowed(stop(work));
});

test('uncommitted change to a tracked file: block, naming the file', () => {
  const { work } = fixture();
  git(work, 'push', '-q', '-u', 'origin', 'claude/work');
  writeFileSync(join(work, 'a.txt'), 'changed\n');
  assert.match(blocked(stop(work)), /uncommitted[\s\S]*a\.txt/);
});

test('untracked files: block, naming them', () => {
  const { work } = fixture();
  git(work, 'push', '-q', '-u', 'origin', 'claude/work');
  writeFileSync(join(work, 'new.txt'), 'x\n');
  assert.match(blocked(stop(work)), /untracked[\s\S]*new\.txt/i);
});

test('gitignored and info/exclude files do not block', () => {
  const { work } = fixture();
  git(work, 'push', '-q', '-u', 'origin', 'claude/work');
  writeFileSync(join(work, '.git', 'info', 'exclude'), 'hidden.txt\n');
  writeFileSync(join(work, 'hidden.txt'), 'x\n');
  allowed(stop(work));
});

test('pushed without -u (no upstream): allow', () => {
  const { work } = fixture();
  writeFileSync(join(work, 'a.txt'), 'two\n');
  git(work, 'commit', '-qam', 'two');
  git(work, 'push', '-q', 'origin', 'claude/work');
  allowed(stop(work));
});

test('upstream is origin/main but the commit is pushed to another branch: allow', () => {
  const { work } = fixture();
  git(work, 'branch', '-q', '--set-upstream-to=origin/main');
  writeFileSync(join(work, 'a.txt'), 'two\n');
  git(work, 'commit', '-qam', 'two');
  git(work, 'push', '-q', 'origin', 'claude/work');
  allowed(stop(work));
});

test('no origin/main at all and unpushed commits: block', () => {
  const root = tempDir('cloud-stop-guard-nomain-');
  const work = join(root, 'work');
  mkdirSync(work);
  git(work, 'init', '-q', '-b', 'claude/x');
  git(work, 'remote', 'add', 'origin', join(root, 'nowhere.git'));
  writeFileSync(join(work, 'a.txt'), 'a\n');
  git(work, 'add', 'a.txt');
  git(work, 'commit', '-qm', 'init');
  assert.match(blocked(stop(work)), /not pushed/i);
});

test('a payload with agent_id (a subagent): allow even when dirty', () => {
  const { work } = fixture();
  writeFileSync(join(work, 'a.txt'), 'changed\n');
  allowed(stop(work, { extra: { agent_id: 'a1' } }));
});

test('detached HEAD: allow', () => {
  const { work } = fixture();
  git(work, 'checkout', '-q', '--detach');
  writeFileSync(join(work, 'a.txt'), 'changed\n');
  allowed(stop(work));
});

test('commits ahead of the upstream: block', () => {
  const { work } = fixture();
  git(work, 'push', '-q', '-u', 'origin', 'claude/work');
  writeFileSync(join(work, 'a.txt'), 'two\n');
  git(work, 'commit', '-qam', 'two');
  assert.match(blocked(stop(work)), /not pushed|unpushed/i);
});

test('no upstream, commits ahead of origin/main: block', () => {
  const { work } = fixture();
  writeFileSync(join(work, 'a.txt'), 'two\n');
  git(work, 'commit', '-qam', 'two');
  assert.match(blocked(stop(work)), /not pushed to any remote/);
});

test('no upstream, nothing ahead of origin/main: allow', () => {
  const { work } = fixture();
  allowed(stop(work));
});

test('stop_hook_active: allow even when dirty', () => {
  const { work } = fixture();
  writeFileSync(join(work, 'a.txt'), 'changed\n');
  allowed(stop(work, { extra: { stop_hook_active: true } }));
});

test('a branch outside claude/: allow even when dirty', () => {
  const { work } = fixture('feature/x');
  writeFileSync(join(work, 'a.txt'), 'changed\n');
  allowed(stop(work));
});

test('not a git directory: allow, and nothing is written to the hook error log', () => {
  const dir = tempDir('cloud-stop-guard-plain-');
  mkdirSync(join(dir, 'sub'));
  const home = tempDir('cloud-stop-guard-home-');
  const sub = join(dir, 'sub');
  const r = spawnHarness(HOOK, [], { home, cwd: sub, env: CLOUD, input: JSON.stringify({ hook_event_name: 'Stop', cwd: sub }) });
  allowed({ code: r.status, stdout: r.stdout, stderr: r.stderr });
  const log = join(home, '.claude', 'hook-errors.log');
  assert.equal(existsSync(log) ? readFileSync(log, 'utf8') : '', '');
});

test('unborn claude/ branch: untracked files still block, and a clean one allows', () => {
  const dir = tempDir('cloud-stop-guard-unborn-');
  git(dir, 'init', '-q', '-b', 'claude/new');
  allowed(stop(dir));
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  assert.match(blocked(stop(dir)), /untracked[\s\S]*a\.txt/i);
});

test('unborn claude/ branch: a staged file blocks', () => {
  const dir = tempDir('cloud-stop-guard-unborn-staged-');
  git(dir, 'init', '-q', '-b', 'claude/new');
  writeFileSync(join(dir, 'b.txt'), 'b\n');
  git(dir, 'add', 'b.txt');
  assert.match(blocked(stop(dir)), /b\.txt/);
});

test('the block reason names the real branch', () => {
  const { work } = fixture('claude/real-name');
  writeFileSync(join(work, 'a.txt'), 'changed\n');
  const reason = blocked(stop(work));
  assert.match(reason, /git push -u origin claude\/real-name/);
  assert.doesNotMatch(reason, /<branch>/);
});

test('not a cloud session: allow even when dirty', () => {
  const { work } = fixture();
  writeFileSync(join(work, 'a.txt'), 'changed\n');
  allowed(stop(work, { env: {} }));
});

test('garbage on stdin fails open', () => {
  const r = spawnHarness(HOOK, [], { env: CLOUD, input: '{not json' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '');
});
