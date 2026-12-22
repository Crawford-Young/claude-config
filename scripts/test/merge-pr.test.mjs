// node --test scripts/test/merge-pr.test.mjs
// merge-pr.sh against a fake `gh` that logs its arguments: a valid call makes the one pinned merge,
// anything else never reaches gh.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './_spawn.mjs';

const SCRIPT = fileURLToPath(new URL('../merge-pr.sh', import.meta.url));
const skip = process.platform === 'win32' ? 'installed in Linux containers only' : false;
const SHA = '625c91fd40487d939f2fe963a4f5ec7de8479cda';

function run(args) {
  const dir = tempDir('merge-pr-');
  const log = join(dir, 'argv');
  writeFileSync(join(dir, 'gh'), `#!/bin/bash\nprintf '%s\\n' "$@" > '${log}'\nexit 7\n`);
  chmodSync(join(dir, 'gh'), 0o755);
  const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}` } });
  return { status: r.status, argv: existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : null };
}

test('a valid call makes one pinned merge and returns the exit code from gh', { skip }, () => {
  for (const method of ['rebase', 'squash', 'merge']) {
    assert.deepEqual(run(['what-is-dark', '51', method, SHA]), {
      status: 7,
      argv: ['api', '-X', 'PUT', 'repos/Crawford-Young/what-is-dark/pulls/51/merge', '-f', `merge_method=${method}`, '-f', `sha=${SHA}`],
    });
  }
});

test('anything else is refused before gh runs', { skip }, () => {
  const ok = ['zz', '5', 'rebase', SHA];
  const swap = (i, v) => ok.map((a, j) => (i === j ? v : a));
  for (const args of [
    [],
    ok.slice(0, 3),
    [...ok, '--hostname=example.com'],
    [...ok, '-XDELETE'],
    ...['', '..', '.', '../other/zz', 'zz/contents', 'zz%2Fx', 'zz?x=', 'zz#', 'zz x', 'zz\nx', '{branch}', ':branch', '*'].map((v) => swap(0, v)),
    ...['', '0', '5/reviews/7', '5?x=', '-5', '5\n6', '..'].map((v) => swap(1, v)),
    ...['', 'delete', 'xrebase', 'rebasex', 'rebase\n', 'rebase -XDELETE'].map((v) => swap(2, v)),
    ...['', SHA.slice(0, 7), `${SHA}0`, `${SHA}\n`, SHA.toUpperCase(), '@/etc/hostname'].map((v) => swap(3, v)),
  ]) {
    assert.deepEqual(run(args), { status: 2, argv: null }, JSON.stringify(args));
  }
});
