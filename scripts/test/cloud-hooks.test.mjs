// node --test scripts/test/cloud-hooks.test.mjs
// cloud-hooks.mjs wires context-gauge and subagent-budget into a checkout's untracked
// .claude/settings.json (#473): the merge is pure, the CLI is run against throwaway repos.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHarness, tempDir } from './_spawn.mjs';
import { addExcludeLine, CLOUD_ENV, hookCommand, mergeHooks, WIRING } from '../cloud-hooks.mjs';

const SCRIPT = fileURLToPath(new URL('../cloud-hooks.mjs', import.meta.url));
const HOOKS = '/srv/claude-config/hooks';
const gauge = `node ${HOOKS}/context-gauge.mjs`;
const budget = `node ${HOOKS}/subagent-budget.mjs`;

/** Every command wired under `event`, in order. */
const commands = (settings, event) => (settings.hooks?.[event] ?? []).flatMap((g) => g.hooks.map((h) => h.command));

test('wiring: context-gauge on UserPromptSubmit and PostToolUse, subagent-budget on PreToolUse', () => {
  assert.deepEqual(WIRING, [
    ['UserPromptSubmit', 'context-gauge'],
    ['PostToolUse', 'context-gauge'],
    ['PreToolUse', 'subagent-budget'],
  ]);
  assert.equal(hookCommand(HOOKS, 'context-gauge'), gauge);
});

test('cloud bands: note 200k, handoff 250k, block 300k, as env strings', () => {
  assert.deepEqual(CLOUD_ENV, { CLAUDE_CTX_NUDGE: '200000', CLAUDE_CTX_WARN: '250000', CLAUDE_CTX_BLOCK: '300000' });
});

test('an empty settings object gets the cloud bands in env', () => {
  assert.deepEqual(mergeHooks({}, HOOKS).settings.env, CLOUD_ENV);
});

test('env keys of its own are reset to the cloud bands, others are kept', () => {
  const input = { env: { FOO: '1', CLAUDE_CTX_BLOCK: '120000' }, hooks: {} };
  for (const [event, hook] of WIRING) input.hooks[event] = [{ hooks: [{ type: 'command', command: hookCommand(HOOKS, hook) }] }];
  const { settings, changed } = mergeHooks(input, HOOKS);
  assert.equal(changed, true);
  assert.deepEqual(settings.env, { FOO: '1', ...CLOUD_ENV });
  assert.equal(input.env.CLAUDE_CTX_BLOCK, '120000');
});

test('an empty settings object gets all three hooks, no matcher', () => {
  const { settings, changed } = mergeHooks({}, HOOKS);
  assert.equal(changed, true);
  assert.deepEqual(settings.hooks, {
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: gauge }] }],
    PostToolUse: [{ hooks: [{ type: 'command', command: gauge }] }],
    PreToolUse: [{ hooks: [{ type: 'command', command: budget }] }],
  });
});

test('every existing key and hook is kept, and the input is not mutated', () => {
  const mine = { type: 'command', command: 'node lint.mjs' };
  const input = {
    env: { FOO: '1' },
    permissions: { allow: ['Bash(ls)'] },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [mine] }], Stop: [{ hooks: [mine] }] },
  };
  const before = structuredClone(input);
  const { settings } = mergeHooks(input, HOOKS);
  assert.deepEqual(input, before);
  assert.deepEqual(settings.env, { FOO: '1', ...CLOUD_ENV });
  assert.deepEqual(settings.permissions, { allow: ['Bash(ls)'] });
  assert.deepEqual(settings.hooks.Stop, [{ hooks: [mine] }]);
  assert.deepEqual(commands(settings, 'PreToolUse'), ['node lint.mjs', budget]);
  assert.equal(settings.hooks.PreToolUse[0].matcher, 'Bash');
});

test('a second merge adds nothing', () => {
  const once = mergeHooks({}, HOOKS).settings;
  const twice = mergeHooks(once, HOOKS);
  assert.equal(twice.changed, false);
  assert.deepEqual(twice.settings, once);
});

test('a hook already wired inside another group, any matcher, is not added again', () => {
  const s = { hooks: { PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: gauge }] }] } };
  assert.deepEqual(commands(mergeHooks(s, HOOKS).settings, 'PostToolUse'), [gauge]);
});

test('settings it cannot merge into are refused, not overwritten', () => {
  for (const bad of [null, [], 'x', { env: [] }, { env: 'x' }, { hooks: [] }, { hooks: { PreToolUse: {} } }, { hooks: { PreToolUse: [{ hooks: 'x' }] } }]) {
    assert.throws(() => mergeHooks(bad, HOOKS), /settings/, JSON.stringify(bad));
  }
});

test('the exclude line is added once, after a missing final newline', () => {
  const line = '.claude/settings.json';
  assert.equal(addExcludeLine('', line), `${line}\n`);
  assert.equal(addExcludeLine('# git ls-files --others\n*.log', line), `# git ls-files --others\n*.log\n${line}\n`);
  assert.equal(addExcludeLine(`*.log\n${line}\n`, line), null);
});

// --- the CLI, against real throwaway repos ---

function repo() {
  const dir = tempDir('cloud-hooks-');
  const git = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 't@example.invalid');
  git('config', 'user.name', 't');
  const run = () => spawnHarness(SCRIPT, [dir, HOOKS]);
  const settingsPath = join(dir, '.claude', 'settings.json');
  const exclude = () => readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8');
  return { dir, git, run, settingsPath, exclude };
}

test('an untracked settings.json is written and excluded, and a rerun changes nothing', () => {
  const r = repo();
  const first = r.run();
  assert.equal(first.status, 0, first.stderr);
  const settings = JSON.parse(readFileSync(r.settingsPath, 'utf8'));
  assert.deepEqual(commands(settings, 'UserPromptSubmit'), [gauge]);
  assert.deepEqual(commands(settings, 'PreToolUse'), [budget]);
  assert.deepEqual(settings.env, CLOUD_ENV);
  const written = readFileSync(r.settingsPath, 'utf8');
  const excluded = r.exclude();
  assert.equal(excluded.split('\n').filter((l) => l === '.claude/settings.json').length, 1);
  assert.equal(r.git('status', '--porcelain').stdout, '');

  const again = r.run();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readFileSync(r.settingsPath, 'utf8'), written);
  assert.equal(r.exclude(), excluded);
});

test('an existing untracked settings.json keeps its keys', () => {
  const r = repo();
  mkdirSync(join(r.dir, '.claude'));
  writeFileSync(r.settingsPath, JSON.stringify({ env: { A: '1' } }));
  assert.equal(r.run().status, 0);
  const settings = JSON.parse(readFileSync(r.settingsPath, 'utf8'));
  assert.deepEqual(settings.env, { A: '1', ...CLOUD_ENV });
  assert.deepEqual(commands(settings, 'PostToolUse'), [gauge]);
});

test('a tracked settings.json is left alone, with a warning and exit 0', () => {
  const r = repo();
  mkdirSync(join(r.dir, '.claude'));
  writeFileSync(r.settingsPath, '{"env":{}}\n');
  r.git('add', '.claude/settings.json');
  r.git('commit', '-qm', 'settings');
  const res = r.run();
  assert.equal(res.status, 0);
  assert.match(res.stderr, /tracked/);
  assert.equal(readFileSync(r.settingsPath, 'utf8'), '{"env":{}}\n');
  assert.ok(!r.exclude().includes('.claude/settings.json'));
});

test('malformed JSON is left alone, with a warning and exit 0', () => {
  const r = repo();
  mkdirSync(join(r.dir, '.claude'));
  writeFileSync(r.settingsPath, '{ not json');
  const res = r.run();
  assert.equal(res.status, 0);
  assert.match(res.stderr, /left alone/);
  assert.equal(readFileSync(r.settingsPath, 'utf8'), '{ not json');
});

test('missing arguments are a usage error', () => {
  const res = spawnHarness(SCRIPT, []);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /usage/);
});
