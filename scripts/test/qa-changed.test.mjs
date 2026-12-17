// node --test scripts/test/qa-changed.test.mjs
// qa.mjs --changed: the test gate scoped to files changed against the merge-base (#494).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHarness, tempDir, isolatedEnv } from './_spawn.mjs';
import { changedFiles, discoverGates, gateVerdict, scopeGates } from '../qa.mjs';

const qaScript = join(dirname(fileURLToPath(import.meta.url)), '..', 'qa.mjs');

function repo(files) {
  const r = tempDir('qa-changed-');
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(r, f, '..'), { recursive: true });
    writeFileSync(join(r, f), body);
  }
  return r;
}
const scope = (r, files) => scopeGates(r, discoverGates(r), files);
/** spawnHarness without NODE_TEST_CONTEXT and with a private lock dir: a nested `node --test` under this runner would otherwise print child-mode output without its `tests N` line. */
function runQa(args) {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    return spawnHarness(qaScript, args, { env: { CLAUDE_QA_LOCK_DIR: join(tempDir('qa-lock-'), 'lock') } });
  } finally {
    if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved;
  }
}
const SKIP = (g) => `SKIP ${g} (--changed; full gate runs before PR)`;

function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: isolatedEnv(tempDir('git-home-')) });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
/** A git repo with one commit on main, a `origin/main` ref at it, and the files committed. */
function gitRepo(files) {
  const r = repo(files);
  git(r, 'init', '-q', '-b', 'main');
  git(r, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
  git(r, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
  git(r, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(r, 'checkout', '-q', '-b', 'work');
  return r;
}

const VITEST = '{"scripts":{"lint":"x","test":"vitest run","e2e":"pw"},"devDependencies":{"vitest":"1"}}';

test('vitest repo: code files go to `vitest related --run`, other gates are SKIP lines', () => {
  const r = repo({ 'package.json': VITEST });
  const p = scope(r, ['src/a.ts', 'README.md']);
  assert.deepEqual(p.run.map((g) => g.cmd), ['pnpm exec vitest related --run --passWithNoTests "src/a.ts"']);
  assert.deepEqual(p.skip, [SKIP('lint'), SKIP('e2e')]);
  assert.equal(p.note, null);
});

test('a Bun vitest repo runs through bunx', () => {
  const r = repo({ 'package.json': VITEST, 'bun.lock': '' });
  assert.equal(scope(r, ['src/a.ts']).run[0].cmd, 'bunx vitest related --run --passWithNoTests "src/a.ts"');
});

test('jest repo: `jest --findRelatedTests`', () => {
  const r = repo({ 'package.json': '{"scripts":{"test":"jest"},"devDependencies":{"jest":"29"}}' });
  assert.equal(scope(r, ['app/a.tsx']).run[0].cmd, 'pnpm exec jest --findRelatedTests --passWithNoTests "app/a.tsx"');
});

test('node:test marker repo: a changed test runs itself, a changed source runs its named test when it exists', () => {
  const r = repo({
    'scripts/test/a.test.mjs': '',
    'scripts/test/foo.test.mjs': '',
    'scripts/test/hk.test.mjs': '',
    'scripts/foo.mjs': '',
    'hooks/hk.mjs': '',
    'scripts/nothere.mjs': '',
    'scripts/verify-frontmatter.mjs': '',
  });
  const p = scope(r, ['scripts/test/a.test.mjs', 'scripts/foo.mjs', 'hooks/hk.mjs', 'scripts/nothere.mjs']);
  assert.deepEqual(p.run.map((g) => g.cmd), ['node --test "scripts/test/a.test.mjs" "scripts/test/foo.test.mjs" "scripts/test/hk.test.mjs"']);
  assert.deepEqual(p.skip, [SKIP('frontmatter'), 'NOTE --changed: no test named after scripts/nothere.mjs; only the full gate covers it']);
});

test('node:test marker repo: a shared helper (lib.mjs, a test helper) maps to no test and the note says it is not a pass', () => {
  const r = repo({ 'scripts/test/a.test.mjs': '', 'scripts/lib.mjs': '', 'scripts/test/_spawn.mjs': '' });
  const p = scope(r, ['scripts/lib.mjs', 'scripts/test/_spawn.mjs']);
  assert.deepEqual(p.run, []);
  assert.match(p.note, /matched by name.*not a pass: run the full gate/);
  assert.equal(p.code, 1, 'changed code with no test is red');
  assert.equal(scope(r, ['docs/x.md']).code, 0, 'a docs-only change is a note');
});

test('gateVerdict: a scoped vitest/jest run that found no related test is red, not green', () => {
  const v = { name: 'test', cmd: 'pnpm exec vitest related --run --passWithNoTests "src/a.ts"' };
  // Real vitest 5.1.2 output (probed 2026-12-17) when spec files exist but none import the changed file.
  assert.equal(gateVerdict(v, 0, 'No affected test files found, exiting with code 0').ok, false);
  assert.equal(gateVerdict(v, 0, 'No test files found, exiting with code 0').ok, false);
  assert.match(gateVerdict(v, 0, 'No affected test files found, exiting with code 0').reason, /not a pass/);
  const j = { name: 'test', cmd: 'pnpm exec jest --findRelatedTests --passWithNoTests "a.tsx"' };
  assert.equal(gateVerdict(j, 0, 'No tests found, exiting with code 0').ok, false);
  assert.equal(gateVerdict(j, 0, 'Tests:       2 passed, 2 total').ok, true);
  assert.equal(gateVerdict(v, 0, ' Test Files  1 passed (1)\n      Tests  3 passed (3)').ok, true);
  assert.equal(gateVerdict(v, 0, ' Test Files  1 passed (1)\n      Tests  0 passed (0)').ok, false);
  // The full gate has no --passWithNoTests, so its own output text is not read this way.
  assert.equal(gateVerdict({ name: 'test', cmd: 'pnpm test' }, 0, 'No tests found').ok, true);
});

test('no runnable mapping gives a one-line note and nothing to run', () => {
  const j = scope(repo({ justfile: 'check:\n  echo' }), ['a.gd']);
  assert.deepEqual(j.run, []);
  assert.match(j.note, /^--changed: no runnable test mapping/);
  assert.deepEqual(j.skip, []);
  const none = scope(repo({ 'package.json': VITEST }), ['README.md']);
  assert.deepEqual(none.run, []);
  assert.match(none.note, /no test maps to the changed files/);
  const empty = scope(repo({ 'package.json': VITEST }), []);
  assert.match(empty.note, /no changed files/);
  const mjs = scope(repo({ 'scripts/test/a.test.mjs': '' }), ['docs/x.md']);
  assert.deepEqual(mjs.run, []);
  assert.match(mjs.note, /no test maps to the changed files/);
});

test('changedFiles: committed since the merge-base, uncommitted and untracked files; deleted ones drop out', () => {
  const r = gitRepo({ 'a.txt': 'a', 'b.txt': 'b', 'gone.txt': 'g' });
  writeFileSync(join(r, 'c.txt'), 'c');
  git(r, 'add', 'c.txt');
  git(r, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'c');
  writeFileSync(join(r, 'a.txt'), 'a2'); // uncommitted
  writeFileSync(join(r, 'new.txt'), 'n'); // untracked
  git(r, 'rm', '-q', 'gone.txt');
  assert.deepEqual(changedFiles(r, 'origin/main').sort(), ['a.txt', 'c.txt', 'new.txt']);
});

test('changedFiles: an unknown base is an error naming it', () => {
  const r = gitRepo({ 'a.txt': 'a' });
  assert.throws(() => changedFiles(r, 'origin/nope'), /origin\/nope/);
  assert.throws(() => changedFiles(r, '.'), /put the repo first/);
});

test('changedFiles: a non-ASCII path comes back as itself', () => {
  const r = gitRepo({ 'a.txt': 'a' });
  mkdirSync(join(r, 'sé ç'));
  writeFileSync(join(r, 'sé ç', 'z.mjs'), 'z');
  assert.deepEqual(changedFiles(r, 'origin/main'), ['sé ç/z.mjs']);
});

test('CLI --changed: runs only the mapped node:test file, SKIPs the rest, keeps EXIT: and the lock', () => {
  const passing = "import test from 'node:test';test('x',()=>{});";
  const r = gitRepo({
    'scripts/test/foo.test.mjs': passing,
    'scripts/test/other.test.mjs': "import test from 'node:test';test('y',()=>{throw new Error('should not run')});",
    'scripts/foo.mjs': '',
    'scripts/verify-frontmatter.mjs': 'process.exit(1)',
  });
  writeFileSync(join(r, 'scripts/foo.mjs'), '// edited');
  const out = runQa([r, '--changed']);
  const text = `${out.stdout}${out.stderr}`;
  assert.equal(out.status, 0, text);
  assert.match(text, /EXIT:0 test \(node --test "scripts\/test\/foo\.test\.mjs"\)/);
  assert.ok(text.includes(SKIP('frontmatter')), text);
  assert.ok(!text.includes('other.test.mjs'), text);
});

test('CLI --changed: takes an explicit base; a red scoped test exits 1 with FULL_LOG', () => {
  const r = gitRepo({
    'scripts/test/foo.test.mjs': "import test from 'node:test';test('x',()=>{throw new Error('boom')});",
    'scripts/foo.mjs': '',
  });
  writeFileSync(join(r, 'scripts/foo.mjs'), '// edited');
  const out = runQa([r, '--changed', 'origin/main']);
  const text = `${out.stdout}${out.stderr}`;
  assert.equal(out.status, 1, text);
  assert.match(text, /EXIT:1 test/);
  assert.match(text, /FULL_LOG:/);
});

test('CLI --changed with nothing changed prints one line and exits 0 without running a test', () => {
  const r = gitRepo({ 'scripts/test/foo.test.mjs': "import test from 'node:test';test('x',()=>{throw new Error('ran')});" });
  const out = runQa([r, '--changed']);
  const text = `${out.stdout}${out.stderr}`;
  assert.equal(out.status, 0, text);
  assert.match(text, /--changed: no changed files/);
  assert.ok(!text.includes('EXIT:'), text);
});
