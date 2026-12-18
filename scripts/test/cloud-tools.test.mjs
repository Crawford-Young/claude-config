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
  const kept = [
    'send_message', 'create_session', 'get_session', 'list_sessions', 'list_events', 'get_event',
    'archive_session', 'interrupt_session', 'set_session_title', 'send_later', 'subscribe_pr_activity',
    'unsubscribe_pr_activity', 'list_triggers', 'get_trigger', 'create_trigger', 'update_trigger',
    'delete_trigger', 'fire_trigger', 'list_repos', 'add_repo', 'register_repo_root',
    'read_documentation', 'request_credential', 'get_environment', 'update_environment', 'list_environments',
  ];
  for (const t of kept) {
    assert.ok(!DENY.includes(`mcp__claude-code-remote__${t}`), t);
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
