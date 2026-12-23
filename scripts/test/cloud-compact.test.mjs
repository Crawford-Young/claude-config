// node --test scripts/test/cloud-compact.test.mjs
// cloud-compact.mjs pins the 200k auto-compact window: modelSettings.<id>.autoCompactWindow in the
// user settings (primary) and CLAUDE_CODE_AUTO_COMPACT_WINDOW in managed settings. Merges are pure;
// the CLI runs against throwaway files in a temp HOME, never the real ~/.claude.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHarness, tempDir } from './_spawn.mjs';
import { COMPACT_ENV, MANAGED_SETTINGS, claudeModelIds, mergeCompact, mergeModelWindow } from '../cloud-compact.mjs';

const SCRIPT = fileURLToPath(new URL('../cloud-compact.mjs', import.meta.url));
const run = (file, user = join(tempDir('cloud-compact-user-'), 'settings.json')) =>
  spawnHarness(SCRIPT, [file], { env: { CLOUD_COMPACT_USER_SETTINGS: user } });

test('pins a 200k window in the Linux managed settings file', () => {
  assert.deepEqual(COMPACT_ENV, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' });
  assert.equal(MANAGED_SETTINGS, '/etc/claude-code/managed-settings.json');
});

test('merge keeps every other key, replaces a wrong window, and is pure', () => {
  const input = { permissions: { deny: ['x'] }, env: { FOO: '1', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '980000' } };
  const { settings, changed } = mergeCompact(input);
  assert.ok(changed);
  assert.deepEqual(settings, { permissions: { deny: ['x'] }, env: { FOO: '1', ...COMPACT_ENV } });
  assert.equal(input.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '980000');
  assert.equal(mergeCompact(settings).changed, false);
  assert.throws(() => mergeCompact({ env: [] }), /env is not an object/);
});

test('CLI creates the file and its directory, then leaves it unchanged', () => {
  const file = join(tempDir('cloud-compact-'), 'etc', 'managed-settings.json');
  const first = run(file);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /written/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { env: COMPACT_ENV });
  assert.match(run(file).stdout, /unchanged/);
});

test('CLI leaves invalid JSON alone with a warning and exit 0', () => {
  const file = join(tempDir('cloud-compact-'), 'managed-settings.json');
  writeFileSync(file, '{ not json');
  const r = run(file);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /managed skipped/);
  assert.equal(readFileSync(file, 'utf8'), '{ not json');
});

test('claudeModelIds lists every claude-* id in prices.json', () => {
  const ids = claudeModelIds();
  assert.ok(ids.includes('claude-opus-5-5') && ids.includes('claude-sonnet-5-5'));
  assert.ok(ids.every((id) => id.startsWith('claude-')));
});

test('mergeModelWindow keeps other keys and models and is pure', () => {
  const input = { hooks: { Stop: [] }, modelSettings: { a: { autoCompactWindow: 300000, other: 1 }, z: { keep: true } } };
  const { settings, changed } = mergeModelWindow(input, ['a', 'b']);
  assert.ok(changed);
  assert.deepEqual(settings, {
    hooks: { Stop: [] },
    modelSettings: { a: { autoCompactWindow: 200000, other: 1 }, b: { autoCompactWindow: 200000 }, z: { keep: true } },
  });
  assert.equal(input.modelSettings.a.autoCompactWindow, 300000);
  assert.equal(mergeModelWindow(settings, ['a', 'b']).changed, false);
  assert.throws(() => mergeModelWindow({ modelSettings: [] }, ['a']), /modelSettings is not an object/);
});

test('CLI merges the user settings, prints one line, and is idempotent', () => {
  const dir = tempDir('cloud-compact-user-');
  const user = join(dir, '.claude', 'settings.json');
  mkdirSync(join(dir, '.claude'));
  writeFileSync(user, JSON.stringify({ hooks: { Stop: [] }, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 300000, x: 1 } } }));
  const managed = join(tempDir('cloud-compact-'), 'managed-settings.json');
  const first = run(managed, user);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim().split('\n').length, 1);
  assert.match(first.stdout, /user written/);
  const got = JSON.parse(readFileSync(user, 'utf8'));
  assert.deepEqual(got.hooks, { Stop: [] });
  assert.equal(got.modelSettings['claude-opus-5-5'].x, 1);
  for (const id of claudeModelIds()) assert.equal(got.modelSettings[id].autoCompactWindow, 200000);
  assert.match(run(managed, user).stdout, /user unchanged/);
});

test('CLI with a broken user file warns, leaves it, still pins managed, exits 0', () => {
  const user = join(tempDir('cloud-compact-user-'), 'settings.json');
  writeFileSync(user, '{ nope');
  const managed = join(tempDir('cloud-compact-'), 'managed-settings.json');
  const r = run(managed, user);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /user skipped/);
  assert.equal(readFileSync(user, 'utf8'), '{ nope');
  assert.deepEqual(JSON.parse(readFileSync(managed, 'utf8')), { env: COMPACT_ENV });
});

test('CLI creates a missing user settings file and its directory', () => {
  const user = join(tempDir('cloud-compact-user-'), '.claude', 'settings.json');
  const r = run(join(tempDir('cloud-compact-'), 'managed-settings.json'), user);
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(readFileSync(user, 'utf8'));
  for (const id of claudeModelIds()) assert.equal(got.modelSettings[id].autoCompactWindow, 200000);
});

test('mergeModelWindow rejects non-object settings and model entries', () => {
  assert.throws(() => mergeModelWindow(null, ['a']), /settings is not a JSON object/);
  assert.throws(() => mergeModelWindow([], ['a']), /settings is not a JSON object/);
  assert.throws(() => mergeModelWindow({ modelSettings: { a: 5 } }, ['a']), /modelSettings\.a is not an object/);
});

test('the merge pins effortLevel high for Opus 5.6 only (#529)', () => {
  const { settings, changed } = mergeModelWindow({}, ['claude-opus-5-6', 'claude-sonnet-5-6']);
  assert.ok(changed);
  assert.deepEqual(settings.modelSettings, {
    'claude-opus-5-6': { autoCompactWindow: 200000, effortLevel: 'high' },
    'claude-sonnet-5-6': { autoCompactWindow: 200000 },
  });
  // A window already pinned still gets the missing effort.
  const pinned = { modelSettings: { 'claude-opus-5-6': { autoCompactWindow: 200000 } } };
  const added = mergeModelWindow(pinned, ['claude-opus-5-6']);
  assert.ok(added.changed);
  assert.equal(added.settings.modelSettings['claude-opus-5-6'].effortLevel, 'high');
  assert.equal(mergeModelWindow(added.settings, ['claude-opus-5-6']).changed, false);
});

test('CLI keeps an effortLevel the user already set (#529)', () => {
  const user = join(tempDir('cloud-compact-user-'), 'settings.json');
  writeFileSync(user, JSON.stringify({ modelSettings: { 'claude-opus-5-6': { effortLevel: 'medium' } } }));
  const r = run(join(tempDir('cloud-compact-'), 'managed-settings.json'), user);
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(readFileSync(user, 'utf8'));
  assert.deepEqual(got.modelSettings['claude-opus-5-6'], { effortLevel: 'medium', autoCompactWindow: 200000 });
});

const runWindow = (...args) => {
  const user = join(tempDir('cloud-compact-user-'), 'settings.json');
  const managed = join(tempDir('cloud-compact-'), 'managed-settings.json');
  const go = (...a) => spawnHarness(SCRIPT, [...a, managed], { env: { CLOUD_COMPACT_USER_SETTINGS: user } });
  const windows = () => [
    JSON.parse(readFileSync(user, 'utf8')).modelSettings['claude-opus-5-6'].autoCompactWindow,
    JSON.parse(readFileSync(managed, 'utf8')).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
  ];
  return { first: go(...args), go, windows, user, managed };
};

test('CLI --window sets both files, and a run without it goes back to 200000', () => {
  const { first, go, windows } = runWindow('--window=260000');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /autoCompactWindow 260000/);
  assert.deepEqual(windows(), [260000, '260000']);
  assert.equal(go().status, 0);
  assert.deepEqual(windows(), [200000, '200000']);
});

test('CLI --window accepts 200000 and 300000', () => {
  assert.deepEqual(runWindow('--window=200000').windows(), [200000, '200000']);
  assert.deepEqual(runWindow('--window=300000').windows(), [300000, '300000']);
});

test('CLI refuses a window outside 200000 to 300000, or an unknown flag, and writes nothing', () => {
  for (const arg of ['--window=300001', '--window=199999', '--window=', '--window=abc', '--window=2.5e5', '--window', '--windw=260000', '-window=260000', 'window=260000']) {
    const { first, user, managed } = runWindow(arg);
    assert.equal(first.status, 1, arg);
    assert.match(first.stderr, /200000 to 300000/, arg);
    assert.ok(!existsSync(user) && !existsSync(managed), arg);
  }
});
