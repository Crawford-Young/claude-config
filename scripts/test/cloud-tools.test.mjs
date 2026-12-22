// node --test scripts/test/cloud-tools.test.mjs
// cloud-tools.mjs appends deny rules for unused connector tools, and the allow rule for merging a
// pull request, to the user settings. The merge is pure; the CLI runs against a throwaway file, never the real ~/.claude.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHarness, tempDir } from './_spawn.mjs';
import { ALLOW, DENY, MERGE_DENY, mergeRules } from '../cloud-tools.mjs';

const SCRIPT = fileURLToPath(new URL('../cloud-tools.mjs', import.meta.url));
const ALL_DENY = [...DENY, ...MERGE_DENY];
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
  const { settings, changed } = mergeRules(input);
  assert.ok(changed);
  assert.deepEqual(settings.permissions.deny, ['Owner(rule)', ...ALL_DENY]);
  assert.deepEqual(settings.permissions.allow, ['Bash', ...ALLOW]);
  assert.deepEqual(settings.modelSettings, { a: 1 });
  assert.deepEqual(input.permissions, { allow: ['Bash'], deny: ['Owner(rule)'] });
  assert.equal(mergeRules(settings).changed, false);
  assert.throws(() => mergeRules({ permissions: { deny: 'x' } }), /deny is not an array/);
  assert.throws(() => mergeRules({ permissions: { allow: 'x' } }), /allow is not an array/);
});

// A simplified version of Claude Code's matching: `*` is any text, spaces included, `\*` is a literal
// star, and a deny beats an allow. The CLI is stricter on tabs, quoting, variables and compound commands, and looser on some
// prefixes (`LANG=C`, `timeout 30`).
const matches = (rule, cmd) => {
  const text = rule.slice('Bash('.length, -1).replace(/\\\*|[*.+?^${}()|[\]\\]/g, (m) => {
    if (m === '*') return '[\\s\\S]*';
    return m.length === 2 ? m : `\\${m}`;
  });
  return new RegExp(`^${text}$`).test(cmd);
};
const verdict = (cmd) => {
  if (MERGE_DENY.some((r) => matches(r, cmd))) return 'deny';
  return ALLOW.some((r) => matches(r, cmd)) ? 'allow' : 'check';
};
const PUT = 'gh api -X PUT repos/Crawford-Young/';
const FIELDS = '-f merge_method=rebase -f sha=625c91fd40487d939f2fe963a4f5ec7de8479cda';

test('a pinned merge in an owner repo is allowed, for each merge method', () => {
  for (const method of ['rebase', 'squash', 'merge']) {
    const cmd = `${PUT}what-is-dark/pulls/51/merge -f merge_method=${method} -f sha=8be5345`;
    assert.equal(verdict(cmd), 'allow', cmd);
  }
});

test('nothing else that carries the merge text is allowed', () => {
  for (const cmd of [
    `${PUT}zz -X DELETE -f a=/pulls/5/merge ${FIELDS}`,
    `${PUT}zz/pulls/5/merge ${FIELDS} -X DELETE`,
    `${PUT}zz/pulls/5/merge ${FIELDS} -iXDELETE`,
    `${PUT}zz/pulls/5/merge ${FIELDS} --method DELETE`,
    `${PUT}zz/pulls/5/merge ${FIELDS} --hostname example.com`,
    `${PUT}zz/git/refs/heads/main -X PATCH -F force=true -f a=/pulls/5/merge ${FIELDS}`,
    `${PUT}zz/contents/a.md -f content=eA== -f message=/pulls/5/merge ${FIELDS}`,
    `${PUT}zz/contents/pulls/5/merge ${FIELDS}`,
    `${PUT}zz/pulls/5/update-branch?x=/merge ${FIELDS}`,
    `${PUT}zz/pulls/5 -f a=/merge ${FIELDS}`,
    `${PUT}zz?x=/pulls/5/merge ${FIELDS} -X DELETE`,
    `${PUT}zz?x=/pulls/5/merge ${FIELDS}`,
    `${PUT}zz#/pulls/5/merge ${FIELDS}`,
    `${PUT}zz%2Fcontents%2Fa.md?x=/pulls/5/merge ${FIELDS} -f message=hi -f content=eA== -f branch=main`,
    `${PUT}zz%2Fcollaborators%2Fsomeone?x=/pulls/5/merge ${FIELDS}`,
    `${PUT}zz/pulls/5%2Fupdate-branch?x=/merge ${FIELDS}`,
    `${PUT}..%2Fother%2Fzz/pulls/5/merge ${FIELDS}`,
    `${PUT}{branch}/pulls/5/merge ${FIELDS}`,
    `${PUT}{repo}/pulls/5/merge ${FIELDS}`,
    `${PUT}:branch/pulls/5/merge ${FIELDS}`,
    `${PUT}zz%2Fx/pulls/5/merge ${FIELDS}`,
    `${PUT}../pulls/5/merge ${FIELDS}`,
    `${PUT}zz/pulls/../merge ${FIELDS}`,
    `${PUT}zz/pulls/5/reviews/7/merge ${FIELDS}`,
    `${PUT}zz/pulls/5/merge ${FIELDS} -f commit_title=hi`,
    `${PUT}zz/pulls/5/merge ${FIELDS} -F commit_message=@/etc/hostname`,
    `${PUT}zz/pulls/5/merge -f merge_method=rebase -f content=eA== -f sha=8be5345`,
    `${PUT}../other/zz/pulls/5/merge ${FIELDS}`,
    `gh api -X PUT repos/other/zz/pulls/5/merge ${FIELDS}`,
    `${PUT}zz/pulls/5/merge -f merge_method=rebase`,
  ]) {
    assert.notEqual(verdict(cmd), 'allow', cmd);
  }
});

test('a glob, a brace or a flag before the method is denied, not left to the check', () => {
  for (const cmd of [
    `${PUT}zz*/pulls/5/merge ${FIELDS}`,
    `${PUT}z[z]/pulls/5/merge ${FIELDS}`,
    `${PUT}zz/pulls/5/merge ${FIELDS} *`,
    `${PUT}zz/pulls/5/merge ${FIELDS} ?-hostname*`,
    `${PUT}zz/pulls/5/merge ${FIELDS} ?XDELETE`,
    `${PUT}zz/pulls/5/merge ${FIELDS} [-]XDELETE`,
    `${PUT}zz/pulls/5/merge ${FIELDS} {a,b}`,
    `${PUT}zz/pulls/5/merge -XDELETE ${FIELDS}`,
    `${PUT}zz/pulls/5/merge --hostname example.com ${FIELDS}`,
  ]) {
    assert.equal(verdict(cmd), 'deny', cmd);
  }
});

test('a file that already has the deny rules still gets the allow rule', () => {
  const { settings, changed } = mergeRules({ permissions: { deny: ALL_DENY } });
  assert.ok(changed);
  assert.deepEqual(settings.permissions, { deny: ALL_DENY, allow: ALLOW });
});

test('CLI creates the file, then leaves it unchanged; a broken file is skipped with exit 0', () => {
  const file = join(tempDir('cloud-tools-'), '.claude', 'settings.json');
  const first = run(file);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /written/);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).permissions, { deny: ALL_DENY, allow: ALLOW });
  assert.match(run(file).stdout, /unchanged/);
  writeFileSync(file, '[]');
  const bad = run(file);
  assert.equal(bad.status, 0);
  assert.match(bad.stdout, /skipped/);
});
