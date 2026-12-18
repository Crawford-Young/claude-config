// node --test scripts/test/cloud-tools.test.mjs
// cloud-tools.mjs appends deny rules for unused connector tools to the user settings. The merge is
// pure; the CLI runs against a throwaway file, never the real ~/.claude.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHarness, tempDir } from './_spawn.mjs';
import { DENY, mergeDeny } from '../cloud-tools.mjs';

const SCRIPT = fileURLToPath(new URL('../cloud-tools.mjs', import.meta.url));
const run = (user) => spawnHarness(SCRIPT, [], { env: { CLOUD_COMPACT_USER_SETTINGS: user } });

test('keeps the tools a director needs', () => {
  for (const kept of ['send_message', 'create_session', 'read_documentation', 'request_credential', 'get_environment', 'add_repo']) {
    assert.ok(!DENY.some((r) => r.endsWith(`__${kept}`)), kept);
  }
  assert.ok(DENY.includes('mcp__claude-artifacts'));
});

test('merge appends once, keeps other rules and keys, and is pure', () => {
  const input = { modelSettings: { a: 1 }, permissions: { allow: ['Bash'], deny: ['Owner(rule)'] } };
  const { settings, changed } = mergeDeny(input);
  assert.ok(changed);
  assert.deepEqual(settings.permissions.deny, ['Owner(rule)', ...DENY]);
  assert.deepEqual(settings.permissions.allow, ['Bash']);
  assert.deepEqual(settings.modelSettings, { a: 1 });
  assert.deepEqual(input.permissions.deny, ['Owner(rule)']);
  assert.equal(mergeDeny(settings).changed, false);
  assert.throws(() => mergeDeny({ permissions: { deny: 'x' } }), /deny is not an array/);
});

test('CLI creates the file, then leaves it unchanged; a broken file is skipped with exit 0', () => {
  const file = join(tempDir('cloud-tools-'), '.claude', 'settings.json');
  const first = run(file);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /written/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).permissions.deny, DENY);
  assert.match(run(file).stdout, /unchanged/);
  writeFileSync(file, '[]');
  const bad = run(file);
  assert.equal(bad.status, 0);
  assert.match(bad.stdout, /skipped/);
});
