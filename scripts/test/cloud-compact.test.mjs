// node --test scripts/test/cloud-compact.test.mjs
// cloud-compact.mjs pins CLAUDE_CODE_AUTO_COMPACT_WINDOW in managed settings: the merge is pure,
// the CLI runs against a throwaway file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHarness, tempDir } from './_spawn.mjs';
import { COMPACT_ENV, MANAGED_SETTINGS, mergeCompact } from '../cloud-compact.mjs';

const SCRIPT = fileURLToPath(new URL('../cloud-compact.mjs', import.meta.url));
const run = (file) => spawnHarness(SCRIPT, [file]);

test('pins a 300k window in the Linux managed settings file', () => {
  assert.deepEqual(COMPACT_ENV, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' });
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
  assert.match(r.stderr, /WARNING/);
  assert.equal(readFileSync(file, 'utf8'), '{ not json');
});
