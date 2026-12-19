// node --test scripts/test/cloud-hooks.test.mjs
// cloud-hooks.mjs wires context-gauge, subagent-budget and cloud-stop-guard into a checkout's untracked
// .claude/settings.json (#473), or a tracked one marked skip-worktree (#475): the merge is
// pure, the CLI is run against throwaway repos.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHarness, tempDir } from './_spawn.mjs';
import { addExcludeLine, CLOUD_ENV, hookCommand, mergeHooks, stripHooks, WIRING } from '../cloud-hooks.mjs';

const SCRIPT = fileURLToPath(new URL('../cloud-hooks.mjs', import.meta.url));
const HOOKS = '/srv/claude-config/hooks';
const gauge = `node "${HOOKS}/context-gauge.mjs"`;
const budget = `node "${HOOKS}/subagent-budget.mjs"`;
const stopGuard = `node "${HOOKS}/cloud-stop-guard.mjs"`;

/** Every command wired under `event`, in order. */
const commands = (settings, event) => (settings.hooks?.[event] ?? []).flatMap((g) => g.hooks.map((h) => h.command));

test('wiring: context-gauge on UserPromptSubmit and PostToolUse, subagent-budget on PreToolUse, cloud-stop-guard on Stop', () => {
  assert.deepEqual(WIRING, [
    ['UserPromptSubmit', 'context-gauge'],
    ['PostToolUse', 'context-gauge'],
    ['PreToolUse', 'subagent-budget'],
    ['Stop', 'cloud-stop-guard'],
  ]);
  assert.equal(hookCommand(HOOKS, 'context-gauge'), gauge);
});

test('cloud bands: informational 125k/135k, block far above any window, as env strings', () => {
  assert.deepEqual(CLOUD_ENV, {
    CLAUDE_CTX_NUDGE: '125000',
    CLAUDE_CTX_WARN: '135000',
    CLAUDE_CTX_BLOCK: '100000000',
    CLAUDE_CTX_CLOUD: '1',
  });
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

test('an empty settings object gets all four hook entries, no matcher', () => {
  const { settings, changed } = mergeHooks({}, HOOKS);
  assert.equal(changed, true);
  assert.deepEqual(settings.hooks, {
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: gauge }] }],
    PostToolUse: [{ hooks: [{ type: 'command', command: gauge }] }],
    PreToolUse: [{ hooks: [{ type: 'command', command: budget }] }],
    Stop: [{ hooks: [{ type: 'command', command: stopGuard }] }],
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
  assert.deepEqual(commands(settings, 'Stop'), ['node lint.mjs', stopGuard]);
  assert.deepEqual(commands(settings, 'PreToolUse'), ['node lint.mjs', budget]);
  assert.equal(settings.hooks.PreToolUse[0].matcher, 'Bash');
});

test('a second merge adds nothing', () => {
  const once = mergeHooks({}, HOOKS).settings;
  const twice = mergeHooks(once, HOOKS);
  assert.equal(twice.changed, false);
  assert.deepEqual(twice.settings, once);
});

test('the hook path is quoted, so a space in it survives the shell', () => {
  assert.equal(hookCommand('/srv/claude config/hooks', 'context-gauge'), 'node "/srv/claude config/hooks/context-gauge.mjs"');
});

test('an unquoted entry from an earlier run counts as wired, so it is not duplicated', () => {
  const old = (hook) => [{ hooks: [{ type: 'command', command: `node ${HOOKS}/${hook}.mjs` }] }];
  const s = { env: CLOUD_ENV, hooks: { UserPromptSubmit: old('context-gauge'), PostToolUse: old('context-gauge'), PreToolUse: old('subagent-budget'), Stop: old('cloud-stop-guard') } };
  const { settings, changed } = mergeHooks(s, HOOKS);
  assert.equal(changed, false);
  assert.deepEqual(settings, s);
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

function repo(hooks = HOOKS) {
  const dir = tempDir('cloud-hooks-');
  const git = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 't@example.invalid');
  git('config', 'user.name', 't');
  const run = () => spawnHarness(SCRIPT, [dir, hooks]);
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

/** Commit `text` as .claude/settings.json in `r`, as a repo that tracks its own settings does. */
function track(r, text) {
  mkdirSync(join(r.dir, '.claude'));
  writeFileSync(r.settingsPath, text);
  r.git('add', '.claude/settings.json');
  r.git('commit', '-qm', 'settings');
}

/** The ls-files -v tag of the settings file: 'S' is skip-worktree, 'H' a plain tracked file. */
const tag = (r) => r.git('ls-files', '-v', '--', '.claude/settings.json').stdout.slice(0, 1);

test('a tracked settings.json gets the hooks merged in its working copy, hidden from git (#475)', () => {
  const r = repo();
  const committed = '{"enabledPlugins":{"x@y":true}}\n';
  track(r, committed);
  const first = r.run();
  assert.equal(first.status, 0, first.stderr);
  const settings = JSON.parse(readFileSync(r.settingsPath, 'utf8'));
  assert.deepEqual(settings.enabledPlugins, { 'x@y': true });
  assert.deepEqual(settings.env, CLOUD_ENV);
  assert.deepEqual(commands(settings, 'UserPromptSubmit'), [gauge]);
  assert.deepEqual(commands(settings, 'PostToolUse'), [gauge]);
  assert.deepEqual(commands(settings, 'PreToolUse'), [budget]);
  assert.equal(tag(r), 'S');
  assert.equal(r.git('status', '--porcelain').stdout, '');
  assert.equal(r.git('show', 'HEAD:.claude/settings.json').stdout, committed);
  assert.ok(!r.exclude().includes('.claude/settings.json'), 'a tracked path needs no exclude line');

  // A commit of everything still leaves the committed file as it was.
  r.git('commit', '-qam', 'all');
  assert.equal(r.git('show', 'HEAD:.claude/settings.json').stdout, committed);

  const written = readFileSync(r.settingsPath, 'utf8');
  const again = r.run();
  assert.equal(again.status, 0, again.stderr);
  assert.equal(readFileSync(r.settingsPath, 'utf8'), written);
  assert.equal(r.git('status', '--porcelain').stdout, '');
});

test('a tracked settings.json with local edits is left alone, with a warning and exit 0', () => {
  const r = repo();
  track(r, '{"env":{}}\n');
  writeFileSync(r.settingsPath, '{"env":{"MINE":"1"}}\n');
  const res = r.run();
  assert.equal(res.status, 0);
  assert.match(res.stderr, /WARNING.*local changes.*left alone/);
  assert.equal(readFileSync(r.settingsPath, 'utf8'), '{"env":{"MINE":"1"}}\n');
  assert.equal(tag(r), 'H');
});

test('a tracked settings.json that is not valid settings is left alone and not hidden', () => {
  const r = repo();
  track(r, '[]\n');
  const res = r.run();
  assert.equal(res.status, 0);
  assert.match(res.stderr, /WARNING.*left alone/);
  assert.equal(readFileSync(r.settingsPath, 'utf8'), '[]\n');
  assert.equal(tag(r), 'H');
});

test('a tracked settings.json staged, deleted, or skip-worktree but absent is left alone', () => {
  const cases = {
    staged: (r) => { writeFileSync(r.settingsPath, '{"env":{"MINE":"1"}}\n'); r.git('add', '.claude/settings.json'); },
    deleted: (r) => unlinkSync(r.settingsPath),
    absent: (r) => { r.git('update-index', '--skip-worktree', '--', '.claude/settings.json'); unlinkSync(r.settingsPath); },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const r = repo();
    track(r, '{"enabledPlugins":{}}\n');
    setup(r);
    const res = r.run();
    assert.equal(res.status, 0, name);
    assert.match(res.stderr, /WARNING.*local changes.*left alone/, name);
    if (name !== 'staged') assert.ok(!existsSync(r.settingsPath), `${name}: nothing written`);
    else assert.equal(readFileSync(r.settingsPath, 'utf8'), '{"env":{"MINE":"1"}}\n');
  }
});

test('a sparse checkout is left alone: git clears skip-worktree on files present on disk', () => {
  const r = repo();
  track(r, '{"enabledPlugins":{}}\n');
  r.git('config', 'core.sparseCheckout', 'true');
  const res = r.run();
  assert.equal(res.status, 0);
  assert.match(res.stderr, /WARNING.*sparse.*left alone/);
  assert.equal(readFileSync(r.settingsPath, 'utf8'), '{"enabledPlugins":{}}\n');
  assert.equal(tag(r), 'H');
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

test('a hooks path with a space is written quoted', () => {
  const r = repo('/srv/claude config/hooks');
  assert.equal(r.run().status, 0);
  const settings = JSON.parse(readFileSync(r.settingsPath, 'utf8'));
  assert.deepEqual(commands(settings, 'PreToolUse'), ['node "/srv/claude config/hooks/subagent-budget.mjs"']);
});

test('a directory that is not a work tree gets nothing written, with a warning and exit 0', () => {
  const plain = tempDir('cloud-hooks-plain-');
  const bare = tempDir('cloud-hooks-bare-');
  spawnSync('git', ['init', '-q', '--bare', bare]);
  for (const dir of [plain, bare]) {
    const res = spawnHarness(SCRIPT, [dir, HOOKS], { env: { GIT_CEILING_DIRECTORIES: dirname(dir) } });
    assert.equal(res.status, 0, dir);
    assert.match(res.stderr, /WARNING.*left alone/, dir);
    assert.ok(!existsSync(join(dir, '.claude')), `${dir}: no settings written`);
  }
});

test('stripHooks undoes mergeHooks: own hooks, env keys and empty containers the base lacked go (#476)', () => {
  const base = { env: { A: '1' }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node mine.mjs' }] }] } };
  const edited = { ...structuredClone(base), enabledPlugins: { 'z@y': true } };
  const wired = mergeHooks(edited, HOOKS).settings;
  assert.deepEqual(stripHooks(wired, base), edited);
  assert.deepEqual(stripHooks(mergeHooks({}, HOOKS).settings, {}), {});
  // A key of its own the session set to another value is the session's edit, and stays.
  const own = mergeHooks({}, HOOKS).settings;
  own.env.CLAUDE_CTX_WARN = '1';
  assert.deepEqual(stripHooks(own, {}), { env: { CLAUDE_CTX_WARN: '1' } });
  // An unquoted entry an earlier run wrote is stripped too.
  const legacy = { hooks: { Stop: [{ hooks: [{ type: 'command', command: `node ${HOOKS}/cloud-stop-guard.mjs` }] }] } };
  assert.deepEqual(stripHooks(legacy, {}), {});
});

test('--stage stages a hidden tracked settings.json without the hooks, keeps them in the working copy (#476)', () => {
  const r = repo();
  track(r, '{"enabledPlugins":{"x@y":true}}\n');
  assert.equal(r.run().status, 0);
  const wired = JSON.parse(readFileSync(r.settingsPath, 'utf8'));
  wired.enabledPlugins['z@y'] = true;
  writeFileSync(r.settingsPath, `${JSON.stringify(wired, null, 2)}\n`);
  assert.equal(r.git('status', '--porcelain').stdout, '', 'the edit is hidden');

  const res = spawnHarness(SCRIPT, ['--stage', r.dir, HOOKS]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /staged/);
  assert.deepEqual(JSON.parse(r.git('show', ':.claude/settings.json').stdout), { enabledPlugins: { 'x@y': true, 'z@y': true } });
  assert.equal(tag(r), 'S', 'the hooks stay hidden');
  assert.deepEqual(JSON.parse(readFileSync(r.settingsPath, 'utf8')), wired, 'the working copy keeps the hooks');
  r.git('commit', '-qm', 'edit');
  const head = r.git('show', 'HEAD:.claude/settings.json').stdout;
  assert.doesNotMatch(head, /CLAUDE_CTX|context-gauge/);
  assert.equal(r.git('status', '--porcelain').stdout, '');
});

test('--stage refuses a settings.json that is not tracked and hidden, exit 1', () => {
  const r = repo();
  assert.equal(r.run().status, 0);
  const res = spawnHarness(SCRIPT, ['--stage', r.dir, HOOKS]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /not a tracked, hidden/);
});

test('stripHooks matches the hooks by file name, whatever directory they were wired with (#476)', () => {
  const wired = mergeHooks({}, '/home/user/claude-config/hooks').settings;
  assert.deepEqual(stripHooks(wired, {}), {});
  const legacy = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node /elsewhere/hooks/cloud-stop-guard.mjs' }] }] } };
  assert.deepEqual(stripHooks(legacy, {}), {});
});

test('--stage strips hooks wired with another directory spelling than the one it is given (#476)', () => {
  const r = repo('/home/user/claude-config/hooks');
  track(r, '{"enabledPlugins":{"x@y":true}}\n');
  assert.equal(r.run().status, 0);
  const res = spawnHarness(SCRIPT, ['--stage', r.dir, '/root/code/claude-config/hooks']);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(r.git('show', ':.claude/settings.json').stdout), { enabledPlugins: { 'x@y': true } });
});

test('--stage refuses, index untouched, when a hook command still names a wired hook after stripping (#476)', () => {
  const r = repo();
  track(r, '{"enabledPlugins":{"x@y":true}}\n');
  assert.equal(r.run().status, 0);
  const wired = JSON.parse(readFileSync(r.settingsPath, 'utf8'));
  wired.hooks.Stop.push({ hooks: [{ type: 'command', command: 'node /x/context-gauge.mjs --extra' }] });
  writeFileSync(r.settingsPath, JSON.stringify(wired));
  const before = r.git('ls-files', '-s', '--', '.claude/settings.json').stdout;
  const res = spawnHarness(SCRIPT, ['--stage', r.dir, HOOKS]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /context-gauge/);
  assert.equal(r.git('ls-files', '-s', '--', '.claude/settings.json').stdout, before);
  assert.equal(tag(r), 'S');
});

test('--stage with no arguments uses the repo of the cwd and the hooks next to the script (#476)', () => {
  const ownHooks = resolve(dirname(SCRIPT), '..', 'hooks');
  const r = repo(ownHooks);
  track(r, '{"enabledPlugins":{"x@y":true}}\n');
  assert.equal(r.run().status, 0);
  const sub = join(r.dir, 'sub');
  mkdirSync(sub);
  const res = spawnHarness(SCRIPT, ['--stage'], { cwd: sub });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(r.git('show', ':.claude/settings.json').stdout), { enabledPlugins: { 'x@y': true } });
});

test('--stage keeps the index mode of the file (#476)', () => {
  const r = repo();
  track(r, '{"enabledPlugins":{"x@y":true}}\n');
  chmodSync(r.settingsPath, 0o755);
  r.git('add', '.claude/settings.json');
  r.git('commit', '-qm', 'exec');
  assert.equal(r.run().status, 0);
  const res = spawnHarness(SCRIPT, ['--stage', r.dir, HOOKS]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(r.git('ls-files', '-s', '--', '.claude/settings.json').stdout, /^100755 /);
});

test('--stage outside a git work tree with no repo argument is a usage error', () => {
  const res = spawnHarness(SCRIPT, ['--stage'], { cwd: tempDir('not-a-repo-') });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /usage/);
});

test('missing arguments are a usage error', () => {
  const res = spawnHarness(SCRIPT, []);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /usage/);
});
