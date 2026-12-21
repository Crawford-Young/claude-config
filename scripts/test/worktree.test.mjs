// node --test scripts/test/worktree.test.mjs — end-to-end against a temp repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { execHarness, spawnHarness, tempDir } from './_spawn.mjs';
import { mkdirSync, writeFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { commitlintConfig, isHuskyRepo, listsPath, lockReason, servePorts } from '../worktree.mjs';

function writeSession(sessionsDir, pid, name, nameSource, entrypoint) {
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, `${pid}.json`), JSON.stringify({ pid, name, nameSource, entrypoint }));
}

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'worktree.mjs');

function sh(cwd, cmd, cmdArgs) {
  return execFileSync(cmd, cmdArgs, { cwd, encoding: 'utf8' });
}

function makeRepoWithOrigin(root) {
  const origin = join(root, 'origin.git');
  mkdirSync(origin);
  sh(root, 'git', ['init', '--bare', origin]);
  const repo = join(root, 'app');
  sh(root, 'git', ['clone', origin, repo]);
  sh(repo, 'git', ['config', 'user.email', 't@t']);
  sh(repo, 'git', ['config', 'user.name', 't']);
  writeFileSync(join(repo, 'README.md'), 'hi\n');
  writeFileSync(join(repo, '.env'), 'SECRET=1\n');
  writeFileSync(join(repo, '.env.local'), 'LOCAL=1\n');
  writeFileSync(join(repo, '.gitignore'), '.env*\n');
  sh(repo, 'git', ['add', 'README.md', '.gitignore']);
  sh(repo, 'git', ['commit', '-m', 'init']);
  sh(repo, 'git', ['branch', '-M', 'main']);
  sh(repo, 'git', ['push', '-u', 'origin', 'main']);
  return repo;
}

test('new copies env files and cuts clean from origin/main; remove cleans up', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };

  const out = execHarness(script, ['new', repo, 'demo'], { encoding: 'utf8', env });
  const wt = join(root, '.worktrees', 'app-demo');
  assert.ok(existsSync(wt), 'worktree dir exists');
  assert.ok(existsSync(join(wt, '.env')), '.env copied');
  assert.ok(existsSync(join(wt, '.env.local')), '.env.local copied');
  assert.match(out, /branch: {3}feat\/demo/);
  assert.doesNotMatch(out, /launch:/, 'no launch line: agents are spawned into the worktree');
  assert.doesNotMatch(out, /WARNING: new branch is not clean/);

  execHarness(script, ['remove', wt], { encoding: 'utf8', env });
  assert.ok(!existsSync(wt), 'worktree dir removed');
  const list = sh(repo, 'git', ['worktree', 'list']);
  assert.doesNotMatch(list, /app-demo/);
});

test('new resolves a bare repo name against the workspace root from any cwd; ./ and absolute paths stay cwd-relative (#423)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  const elsewhere = tempDir('wt-elsewhere-');
  const wtOf = (slug) => join(root, '.worktrees', `app-${slug}`);

  // Two cwds: inside the repo itself, and an unrelated directory outside the workspace.
  for (const [slug, cwd] of [['inrepo', repo], ['outside', elsewhere]]) {
    const r = spawnHarness(script, ['new', 'app', slug], { cwd, env });
    assert.equal(r.status, 0, `cwd ${cwd}: ${r.stderr}`);
    assert.ok(existsSync(wtOf(slug)), `worktree for ${slug} under the workspace root`);
  }

  // A repo under a domain folder is found by bare name too.
  mkdirSync(join(root, 'web'));
  sh(root, 'git', ['clone', join(root, 'origin.git'), join(root, 'web', 'site')]);
  const d = spawnHarness(script, ['new', 'site', 'dom'], { cwd: elsewhere, env });
  assert.equal(d.status, 0, d.stderr);
  assert.ok(existsSync(join(root, '.worktrees', 'site-dom')), 'domain-folder repo found');

  // Explicit paths keep resolving against the cwd.
  const rel = spawnHarness(script, ['new', './app', 'rel'], { cwd: root, env });
  assert.equal(rel.status, 0, rel.stderr);
  assert.ok(existsSync(wtOf('rel')));
  const abs = spawnHarness(script, ['new', repo, 'abs'], { cwd: elsewhere, env });
  assert.equal(abs.status, 0, abs.stderr);
  assert.ok(existsSync(wtOf('abs')));

  const missing = spawnHarness(script, ['new', 'nope', 'x'], { cwd: elsewhere, env });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /not a git repository/);
});

test('remove unlocks a locked worktree so git no longer lists it afterwards (#352)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  execHarness(script, ['new', repo, 'locked'], { encoding: 'utf8', env });
  const wt = join(root, '.worktrees', 'app-locked');
  sh(repo, 'git', ['worktree', 'lock', '--reason', 'claude session locked (pid 1)', wt]);
  assert.match(sh(repo, 'git', ['worktree', 'list', '--porcelain']), /^locked/m, 'fixture is locked');

  const r = spawnHarness(script, ['remove', wt], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(wt), 'worktree dir removed');
  assert.doesNotMatch(sh(repo, 'git', ['worktree', 'list', '--porcelain']), /app-locked/);
  assert.match(r.stdout, /app-locked is locked \(claude session locked \(pid 1\)\); unlocking/, 'names path and reason');
});

test('remove prints no lock line for an unlocked worktree (#352)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  execHarness(script, ['new', repo, 'free'], { encoding: 'utf8', env });
  const wt = join(root, '.worktrees', 'app-free');
  const r = spawnHarness(script, ['remove', wt], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /locked|unlocking/);
});

const PORCELAIN = [
  'worktree C:/code/app\nHEAD aaa\nbranch refs/heads/main\n',
  'worktree C:/code/.worktrees/app-a\nHEAD bbb\nbranch refs/heads/a\nlocked claude session (pid 1)\n',
  'worktree C:/code/.worktrees/my app\nHEAD ccc\ndetached\nlocked\n',
].join('\n');

test('listsPath matches a locked entry, a path with a space, and ignores prefix siblings (#352)', () => {
  assert.ok(listsPath(PORCELAIN, 'C:/code/.worktrees/app-a'), 'locked entry');
  assert.ok(listsPath(PORCELAIN, 'C:/code/.worktrees/my app'), 'space in path');
  assert.ok(!listsPath(PORCELAIN, 'C:/code/.worktrees/app'), 'prefix of app-a must not match');
  assert.ok(!listsPath(PORCELAIN.replace('app-a', 'app-ab'), 'C:/code/.worktrees/app-a'), 'app-ab is not app-a');
  assert.ok(!listsPath('', 'C:/code/app'));
});

test('listsPath ignores drive-letter case, backslashes and a trailing separator (#352)', () => {
  assert.ok(listsPath(PORCELAIN, 'c:\\code\\.worktrees\\app-a'));
  assert.ok(listsPath(PORCELAIN, 'C:\\code\\.worktrees\\app-a\\'));
  assert.ok(listsPath(PORCELAIN.replace(/\n/g, '\r\n'), 'C:/code/.worktrees/app-a'), 'CRLF output');
});

test('listsPath given the realpath matches where the resolved path (8.3 or junction) would not (#352)', () => {
  const longPath = 'C:/Users/young.long/.worktrees/app-x';
  const porcelain = `worktree ${longPath}\nHEAD ddd\n`;
  assert.ok(!listsPath(porcelain, 'C:/Users/YOUNG~1/.worktrees/app-x'), 'short form differs');
  assert.ok(listsPath(porcelain, longPath));
});

test('lockReason returns the reason, empty string for a bare lock, null when unlocked or unlisted (#352)', () => {
  assert.equal(lockReason(PORCELAIN, 'C:/code/.worktrees/app-a'), 'claude session (pid 1)');
  assert.equal(lockReason(PORCELAIN, 'C:/code/.worktrees/my app'), '');
  assert.equal(lockReason(PORCELAIN, 'C:/code/app'), null);
  assert.equal(lockReason(PORCELAIN, 'C:/code/nowhere'), null);
});

test('remove finishes a half-removed worktree: empty dir, no .git pointer', () => {
  const root = tempDir('wt-');
  const dir = join(root, '.worktrees', 'app-half');
  mkdirSync(dir, { recursive: true });

  const out = execHarness(script, ['remove', dir], { encoding: 'utf8', env: { CLAUDE_WORKSPACE_ROOT: root } });
  assert.ok(!existsSync(dir), 'empty directory removed');
  assert.match(out, /half-removed/);
});

test('remove refuses a non-empty dir with no .git pointer, listing what remains', () => {
  const root = tempDir('wt-');
  const dir = join(root, 'not-a-worktree');
  mkdirSync(dir);
  for (let i = 0; i < 12; i++) writeFileSync(join(dir, `file${String(i).padStart(2, '0')}.txt`), 'x');

  const r = spawnHarness(script, ['remove', dir], { env: { CLAUDE_WORKSPACE_ROOT: root } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /file00\.txt/);
  assert.doesNotMatch(r.stderr, /file11\.txt/, 'list is capped');
  assert.match(r.stderr, /and 2 more/);
  assert.ok(existsSync(join(dir, 'file11.txt')), 'nothing deleted');
});

test('remove on a plain file dies and leaves the file', () => {
  const root = tempDir('wt-');
  const file = join(root, 'some-file.txt');
  writeFileSync(file, 'keep me');

  const r = spawnHarness(script, ['remove', file], { env: { CLAUDE_WORKSPACE_ROOT: root } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not a directory/);
  assert.ok(existsSync(file), 'file survives');
});

test('bare remove dies with the usage line instead of targeting the cwd', () => {
  const root = tempDir('wt-');
  const r = spawnHarness(script, ['remove'], { cwd: root, env: { CLAUDE_WORKSPACE_ROOT: root } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: worktree\.mjs remove <worktree-path>/);
  assert.ok(existsSync(root), 'cwd untouched');
});

/**
 * Run `fn` while a child node process holds `dir` as its cwd, then kill it and wait for it
 * to exit (or, with `lifetimeMs`, it exits by itself after that long). The exit promise exists
 * from spawn time, so a child that already died cannot hang
 * the wait.
 */
async function withHolder(dir, fn, lifetimeMs = 0) {
  const hold = lifetimeMs ? `setTimeout(() => {}, ${lifetimeMs})` : 'setInterval(() => {}, 1000)';
  const holder = spawn(process.execPath, ['-e', hold], { cwd: dir, stdio: 'ignore' });
  const exited = new Promise((res) => holder.once('exit', res));
  holder.on('error', () => {});
  try {
    return await fn();
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill();
    await exited;
  }
}

function assertHolderMessage(r) {
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not delete /);
  assert.match(r.stderr, /Likely holder: a Claude session or shell whose working directory is inside this worktree/);
  assert.match(r.stderr, /cd ~\/code/);
}

// A live process whose cwd is inside the worktree makes the directory delete fail on
// Windows (EPERM/EBUSY); POSIX allows the delete, so these cases only exist there.
const heldOpts = { skip: process.platform !== 'win32' && 'a held cwd only blocks deletion on Windows', timeout: 60_000 };

test('remove names the likely holder when the directory delete fails', heldOpts, async () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  execHarness(script, ['new', repo, 'held'], { encoding: 'utf8', env });
  const wt = join(root, '.worktrees', 'app-held');

  await withHolder(wt, () => assertHolderMessage(spawnHarness(script, ['remove', wt], { env })));
});

test('remove retries a pinned-dir EPERM until the holder exits', heldOpts, async () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  execHarness(script, ['new', repo, 'pinned'], { encoding: 'utf8', env });
  const wt = join(root, '.worktrees', 'app-pinned');

  // The holder lets go on its own 1.5 s in, while remove's retries are still running.
  await withHolder(wt, () => {
    const r = spawnHarness(script, ['remove', wt], { env });
    assert.equal(r.status, 0, r.stderr);
  }, 1500);
  assert.ok(!existsSync(wt), 'worktree dir removed once the holder exited');
});

test('retry on a held, already-unregistered empty dir names the holder and keeps the dir', heldOpts, async () => {
  const root = tempDir('wt-');
  const dir = join(root, '.worktrees', 'app-retry');
  mkdirSync(dir, { recursive: true });

  await withHolder(dir, () => assertHolderMessage(spawnHarness(script, ['remove', dir], { env: { CLAUDE_WORKSPACE_ROOT: root } })));
  assert.ok(existsSync(dir), 'directory kept');
});

test('.worktreeinclude overrides the default env set', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  writeFileSync(join(repo, '.worktreeinclude'), '# only this one\n.env.local\n');
  const env = { CLAUDE_WORKSPACE_ROOT: root };

  execHarness(script, ['new', repo, 'inc'], { encoding: 'utf8', env });
  const wt = join(root, '.worktrees', 'app-inc');
  assert.ok(existsSync(join(wt, '.env.local')));
  assert.ok(!existsSync(join(wt, '.env')), '.env excluded by .worktreeinclude');
});

test('new prints no launch line and no session-name warning: agents are spawned into a worktree (#360)', () => {
  const sessions = [['whatever', 'auto'], ['whatever', 'auto', 'claude-desktop'], [undefined, 'auto'], ['some-other-name', 'user'], ['director-harness', 'user']];
  for (const [i, [name, source, entrypoint]] of sessions.entries()) {
    const root = tempDir('wt-');
    const repo = makeRepoWithOrigin(root);
    const sessionsDir = join(root, 'sessions');
    writeSession(sessionsDir, '4242', name, source, entrypoint);
    const env = { CLAUDE_WORKSPACE_ROOT: root, CLAUDE_SESSIONS_DIR: sessionsDir, CLAUDE_PID: '4242' };
    for (const slug of ['72-foo', 'no-number-here', '0-foo', '007-foo']) {
      const r = spawnHarness(script, ['new', repo, slug], { env });
      assert.equal(r.status, 0, `${i} ${slug}: ${r.stderr}`);
      assert.ok(existsSync(join(root, '.worktrees', `app-${slug}`)), `${i} ${slug}: the worktree is made`);
      assert.doesNotMatch(r.stdout, /launch:|claude -n|WARNING: session|TITLE:|\/rename|set_session_title|undefined/, `${i} ${slug}`);
    }
  }
});

// ---- prepush: commitlint over origin/<base>..HEAD (#170) ----

/** A stand-in @commitlint/cli under `dir`: fails any subject in `git log from..to` that isn't
 *  a lowercase conventional one, and echoes the range and cwd it ran with. */
function fakeCommitlint(dir) {
  const pkg = join(dir, 'node_modules', '@commitlint', 'cli');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@commitlint/cli', bin: { commitlint: './cli.js' } }));
  writeFileSync(join(pkg, 'cli.js'), `
const { execFileSync } = require('node:child_process');
const a = process.argv.slice(2);
const from = a[a.indexOf('--from') + 1];
const to = a[a.indexOf('--to') + 1];
console.log('range ' + from + '..' + to.slice(0, 7) + ' cwd ' + process.cwd());
const subjects = execFileSync('git', ['log', '--format=%s', from + '..' + to], { encoding: 'utf8' }).split('\\n').filter(Boolean);
const bad = subjects.filter((s) => !/^[a-z]+(\\(.+\\))?: [a-z]/.test(s));
for (const s of bad) console.log('x subject-case: ' + s);
process.exit(bad.length ? 1 : 0);
`);
}

function commitIn(wt, file, msg) {
  writeFileSync(join(wt, file), `${msg}\n`);
  sh(wt, 'git', ['add', file]);
  sh(wt, 'git', ['commit', '-m', msg]);
}

test('prepush skips a checkout with no commitlint config', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  execHarness(script, ['new', repo, 'nolint'], { env });
  const wt = join(root, '.worktrees', 'app-nolint');
  commitIn(wt, 'a.txt', 'Not Conventional At All');

  const r = spawnHarness(script, ['prepush', wt], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /commitlint: no config in .* skipped/);
});

test('prepush blocks a bad subject over origin/main..HEAD and passes once it is reworded', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  execHarness(script, ['new', repo, 'lint'], { env });
  const wt = join(root, '.worktrees', 'app-lint');
  writeFileSync(join(wt, 'commitlint.config.js'), "module.exports = { extends: ['@commitlint/config-conventional'] };\n");
  fakeCommitlint(wt);

  assert.match(execHarness(script, ['prepush', wt], { env }), /commitlint: no commits over origin\/main\.\.HEAD/);

  commitIn(wt, 'a.txt', 'feat: good one');
  commitIn(wt, 'b.txt', 'feat(hud): HIT/MISS readout'); // the dog-eat-dog#23 subject-case failure
  const bad = spawnHarness(script, ['prepush', wt], { env });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /commitlint failed over origin\/main\.\.HEAD/);
  assert.match(bad.stderr, /range origin\/main\.\.[0-9a-f]{7}/);
  assert.match(bad.stderr, /subject-case: feat\(hud\): HIT\/MISS readout/);
  assert.doesNotMatch(bad.stderr, /subject-case: (feat: good one|init)/, 'only the range is linted');

  sh(wt, 'git', ['commit', '--amend', '-m', 'feat(hud): hit/miss readout']);
  const good = spawnHarness(script, ['prepush', wt], { env });
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /commitlint: 2 commits clean over origin\/main\.\.HEAD \(commitlint\.config\.js\)/);
});

test('prepush fails closed with commitlint uninstalled, and borrows the main checkout install', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  execHarness(script, ['new', repo, 'borrow'], { env });
  const wt = join(root, '.worktrees', 'app-borrow');
  writeFileSync(join(wt, 'package.json'), JSON.stringify({ commitlint: { extends: ['@commitlint/config-conventional'] } }));
  commitIn(wt, 'a.txt', 'fix: one');

  const none = spawnHarness(script, ['prepush', wt], { env });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /commitlint config package\.json found but @commitlint\/cli is not installed/);
  assert.match(none.stderr, /run pnpm install, then re-run prepush/);

  writeFileSync(join(wt, 'bun.lock'), '');
  const bun = spawnHarness(script, ['prepush', wt], { env });
  assert.match(bun.stderr, /run bun install, then re-run prepush/);
  assert.doesNotMatch(bun.stderr, /pnpm/);
  unlinkSync(join(wt, 'bun.lock'));

  fakeCommitlint(repo);
  const borrowed = spawnHarness(script, ['prepush', wt], { env });
  assert.equal(borrowed.status, 0, borrowed.stderr);
  assert.match(borrowed.stdout, /cwd .*app\s*$/m, 'ran from the main checkout');
  assert.match(borrowed.stdout, /1 commit clean over origin\/main\.\.HEAD \(package\.json\)/);
});

// ---- remove: stop the serve-port listener first (#170) ----

test('servePorts reads serve-type Justfile recipes and package.json scripts only', () => {
  const dir = tempDir('wt-ports-');
  writeFileSync(join(dir, 'Justfile'), [
    'port := "1234"',
    'set shell := ["bash", "-c"]',
    '',
    '# run the game',
    'run:',
    '    godot --path . -p 1111',
    '',
    '# serve the web build locally',
    'serve:',
    '    npx serve build/web -p 8060',
    '',
    'deploy host:',
    '    ssh -p 22 {{host}}',
  ].join('\r\n'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    scripts: { dev: 'next dev --port 3001', preview: 'vite preview --port=4173', start: 'PORT=5000 node server.js', test: 'vitest -p 9999' },
  }));
  assert.deepEqual(servePorts(dir), [3001, 4173, 5000, 8060]);
  assert.deepEqual(servePorts(tempDir('wt-ports-')), [], 'no Justfile or package.json');
  assert.equal(commitlintConfig(dir), null, 'package.json with no commitlint key');
});

/** An OS-assigned free port, so concurrent suites never bind the same one. */
function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
}

/** A node server on `port` with `cwd` as its working directory, like the `npx serve` left behind. */
async function startListener(cwd, port) {
  const child = spawn(process.execPath, ['-e', `require('node:http').createServer().listen(${port}, () => console.log('up'))`], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((res) => child.once('exit', res));
  child.on('error', () => {});
  await new Promise((res, rej) => {
    child.stdout.once('data', res);
    child.once('exit', (code) => rej(new Error(`listener exited ${code} before listening on ${port}`)));
  });
  return { child, exited };
}

const lsofMissing = process.platform !== 'win32' && spawnSync('lsof', ['-v']).error;
test('remove --dry-run names the serve-port listener; remove stops it, then removes the worktree', { skip: lsofMissing && 'lsof not installed', timeout: 60_000 }, async () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  execHarness(script, ['new', repo, 'serve'], { env });
  const wt = join(root, '.worktrees', 'app-serve');
  const port = await freePort();
  writeFileSync(join(wt, 'Justfile'), `serve:\n    npx serve build/web -p ${port}\n`);

  const { child, exited } = await startListener(wt, port);
  try {
    const dry = execHarness(script, ['remove', wt, '--dry-run'], { env });
    assert.match(dry, new RegExp(`would stop \\S+ \\(PID \\d+\\) listening on port ${port}`));
    assert.match(dry, /would remove /);
    assert.ok(existsSync(wt), 'dry run removes nothing');
    assert.equal(child.exitCode, null, 'dry run stops nothing');

    const out = execHarness(script, ['remove', wt], { env });
    assert.match(out, new RegExp(`stopped \\S+ \\(PID ${child.pid}\\) listening on port ${port}`));
    await exited;
    assert.ok(!existsSync(wt), 'worktree dir removed');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

test('remove --port rejects a value that is not a port', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  execHarness(script, ['new', repo, 'badport'], { env });
  const wt = join(root, '.worktrees', 'app-badport');

  const r = spawnHarness(script, ['remove', wt, '--port', '80x'], { env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--port needs a port number/);
  assert.ok(existsSync(wt), 'nothing removed');
});

test('isHuskyRepo detects the prepare script or a core.hooksPath under .husky/', () => {
  const root = tempDir('wt-husky-');
  const repo = makeRepoWithOrigin(root);
  assert.equal(isHuskyRepo(repo), false, 'plain repo');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { prepare: 'husky' } }));
  assert.equal(isHuskyRepo(repo), true, 'prepare: husky');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { prepare: 'lefthook install' } }));
  assert.equal(isHuskyRepo(repo), false, 'another hook manager');
  sh(repo, 'git', ['config', 'core.hooksPath', '.husky/_']);
  assert.equal(isHuskyRepo(repo), true, 'hooksPath under .husky/');
});

test('new copies the main checkout husky stubs so commit-msg runs, or warns loudly when it has none', () => {
  const root = tempDir('wt-husky-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { prepare: 'husky' } }));
  sh(repo, 'git', ['add', 'package.json']);
  sh(repo, 'git', ['commit', '-m', 'add husky']);
  sh(repo, 'git', ['push', 'origin', 'main']);

  // main checkout never ran `husky`: nothing to copy, so the warning names the fix
  const bare = execHarness(script, ['new', repo, 'nostubs'], { encoding: 'utf8', env });
  assert.match(bare, /WARNING: husky repo.*pnpm install/);
  assert.ok(!existsSync(join(root, '.worktrees', 'app-nostubs', '.husky', '_')));

  // a Bun repo (bun.lock committed) is told bun, not pnpm
  writeFileSync(join(repo, 'bun.lock'), '');
  sh(repo, 'git', ['add', 'bun.lock']);
  sh(repo, 'git', ['commit', '-m', 'add bun lock']);
  sh(repo, 'git', ['push', 'origin', 'main']);
  const bunOut = execHarness(script, ['new', repo, 'bunstubs'], { encoding: 'utf8', env });
  assert.match(bunOut, /WARNING: husky repo.*`bun install`/);
  assert.doesNotMatch(bunOut, /pnpm/);
  sh(repo, 'git', ['rm', '-q', 'bun.lock']);
  sh(repo, 'git', ['commit', '-m', 'drop bun lock']);
  sh(repo, 'git', ['push', 'origin', 'main']);

  mkdirSync(join(repo, '.husky', '_'), { recursive: true });
  writeFileSync(join(repo, '.husky', '_', 'commit-msg'), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"');
  writeFileSync(join(repo, '.husky', '_', 'h'), '#!/usr/bin/env sh\n');
  const out = execHarness(script, ['new', repo, 'stubs'], { encoding: 'utf8', env });
  const wt = join(root, '.worktrees', 'app-stubs');
  assert.ok(existsSync(join(wt, '.husky', '_', 'commit-msg')), 'commit-msg stub copied');
  assert.ok(existsSync(join(wt, '.husky', '_', 'h')), 'h copied');
  assert.match(out, /husky:\s+copied/);
  assert.doesNotMatch(out, /WARNING: husky/);
});

// ---- new --base: any ref git can resolve, not only origin/<branch> (#280) ----

/** An unpushed local branch `wip` one commit ahead of main; returns its sha. */
function localOnlyBranch(repo) {
  sh(repo, 'git', ['checkout', '-b', 'wip']);
  writeFileSync(join(repo, 'wip.txt'), 'wip\n');
  sh(repo, 'git', ['add', 'wip.txt']);
  sh(repo, 'git', ['commit', '-m', 'wip commit']);
  const sha = sh(repo, 'git', ['rev-parse', 'HEAD']).trim();
  sh(repo, 'git', ['checkout', 'main']);
  return sha;
}
const headOf = (wt) => sh(wt, 'git', ['rev-parse', 'HEAD']).trim();

test('new --base <b> cuts from origin/<b> when it exists on the remote (#280)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  sh(repo, 'git', ['checkout', '-b', 'develop']);
  writeFileSync(join(repo, 'dev.txt'), 'd\n');
  sh(repo, 'git', ['add', 'dev.txt']);
  sh(repo, 'git', ['commit', '-m', 'dev']);
  sh(repo, 'git', ['push', '-u', 'origin', 'develop']);
  const sha = sh(repo, 'git', ['rev-parse', 'HEAD']).trim();
  sh(repo, 'git', ['checkout', 'main']);

  const r = spawnHarness(script, ['new', repo, 'fromremote', '--base', 'develop'], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(headOf(join(root, '.worktrees', 'app-fromremote')), sha);
  assert.match(r.stdout, /from origin\/develop/);
  assert.doesNotMatch(r.stdout, /WARNING: new branch is not clean/);
});

test('new makes one network call (fetch, no ls-remote) when origin has the base branch (#453)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const trace = join(root, 'trace.log');
  const r = spawnHarness(script, ['new', repo, 'onecall'], { env: { CLAUDE_WORKSPACE_ROOT: root, GIT_TRACE: trace } });
  assert.equal(r.status, 0, r.stderr);
  const lines = readFileSync(trace, 'utf8').split('\n');
  const count = (verb) => lines.filter((l) => new RegExp(`git ${verb}( |$)`).test(l) && /built-in|run_command/.test(l)).length;
  assert.equal(count('ls-remote'), 0, 'no ls-remote probe when the fetch succeeds');
  assert.equal(count('fetch'), 1, 'exactly one fetch');
});

test('new --base <local branch never pushed> succeeds from that branch and names it (#280)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  const sha = localOnlyBranch(repo);

  const r = spawnHarness(script, ['new', repo, 'fromlocal', '--base', 'wip'], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(headOf(join(root, '.worktrees', 'app-fromlocal')), sha);
  assert.match(r.stdout, /branch:.*feat\/fromlocal.*\bwip\b/);
  assert.doesNotMatch(r.stdout, /from origin\/wip/, 'not claimed to come from a remote ref that does not exist');
  assert.doesNotMatch(r.stdout, /WARNING: new branch is not clean/);
});

test('new --base <sha of an unpushed local commit> succeeds at that commit and names it (#280)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  const sha = localOnlyBranch(repo);

  const r = spawnHarness(script, ['new', repo, 'fromsha', '--base', sha], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(headOf(join(root, '.worktrees', 'app-fromsha')), sha);
  assert.ok(r.stdout.includes(sha.slice(0, 7)), `log names the sha: ${r.stdout}`);
  assert.doesNotMatch(r.stdout, /WARNING: new branch is not clean/);
});

test('new --base <ref that resolves nowhere> fails naming the ref and creates no worktree (#280)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };

  const r = spawnHarness(script, ['new', repo, 'ghost', '--base', 'nope-ref'], { env });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /nope-ref/);
  assert.match(r.stderr, /resolves to nothing/, 'dies on resolution, not on a fetch error');
  assert.ok(!existsSync(join(root, '.worktrees', 'app-ghost')), 'no worktree dir');
  assert.doesNotMatch(sh(repo, 'git', ['worktree', 'list']), /app-ghost/);
});

test('new with an unreachable origin dies naming the failed ls-remote probe and creates no worktree (#280)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  // origin/main still exists as a stale ref; the remote itself is gone.
  sh(repo, 'git', ['remote', 'set-url', 'origin', join(root, 'does-not-exist.git')]);

  for (const extra of [[], ['--base', 'main']]) {
    const r = spawnHarness(script, ['new', repo, 'dead', ...extra], { env });
    assert.notEqual(r.status, 0, `args ${extra}: should fail:\n${r.stdout}`);
    assert.match(r.stderr, /ls-remote/);
    assert.match(r.stderr, /ls-remote origin refs\/heads\/main/);
    assert.ok(!existsSync(join(root, '.worktrees', 'app-dead')), 'no worktree dir');
  }
});

test('new --base <b> probes the exact branch: remote x/<b> plus an unpushed local <b> cuts from local <b> (#280)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  const sha = localOnlyBranch(repo);
  sh(repo, 'git', ['push', 'origin', 'main:refs/heads/x/wip']);

  const r = spawnHarness(script, ['new', repo, 'suffix', '--base', 'wip'], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(headOf(join(root, '.worktrees', 'app-suffix')), sha);
  assert.doesNotMatch(r.stdout, /from origin\/wip/);
});

/** A branch `gone` pushed then deleted on the remote only: origin/gone survives as a stale tracking ref. */
function staleTrackingRef(root, repo) {
  sh(repo, 'git', ['checkout', '-b', 'gone']);
  writeFileSync(join(repo, 'gone.txt'), 'g\n');
  sh(repo, 'git', ['add', 'gone.txt']);
  sh(repo, 'git', ['commit', '-m', 'gone commit']);
  sh(repo, 'git', ['push', 'origin', 'gone']);
  const sha = sh(repo, 'git', ['rev-parse', 'HEAD']).trim();
  sh(repo, 'git', ['checkout', 'main']);
  sh(join(root, 'origin.git'), 'git', ['branch', '-D', 'gone']);
  return sha;
}

test('new --base <b> with a stale origin/<b> and no local <b> dies naming origin and <b> (#280)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  staleTrackingRef(root, repo);
  sh(repo, 'git', ['branch', '-D', 'gone']);

  const r = spawnHarness(script, ['new', repo, 'stale', '--base', 'gone'], { env });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /origin has no branch gone/);
  assert.ok(!existsSync(join(root, '.worktrees', 'app-stale')), 'no worktree dir');
});

test('new --base <b> with a stale origin/<b> and a local <b> cuts from the local one (#280)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };
  sh(repo, 'git', ['checkout', '-b', 'gone']);
  writeFileSync(join(repo, 'gone.txt'), 'g\n');
  sh(repo, 'git', ['add', 'gone.txt']);
  sh(repo, 'git', ['commit', '-m', 'gone commit']);
  sh(repo, 'git', ['push', 'origin', 'gone']);
  // local gone moves one commit past the stale origin/gone
  writeFileSync(join(repo, 'gone2.txt'), 'g2\n');
  sh(repo, 'git', ['add', 'gone2.txt']);
  sh(repo, 'git', ['commit', '-m', 'gone local']);
  const sha = sh(repo, 'git', ['rev-parse', 'HEAD']).trim();
  sh(repo, 'git', ['checkout', 'main']);
  sh(join(root, 'origin.git'), 'git', ['branch', '-D', 'gone']);

  const r = spawnHarness(script, ['new', repo, 'stalelocal', '--base', 'gone'], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(headOf(join(root, '.worktrees', 'app-stalelocal')), sha);
  assert.doesNotMatch(r.stdout, /from origin\/gone/);
});

test('the usage line documents --base for a slug-less new and for an unknown command (#280)', () => {
  const root = tempDir('wt-');
  const repo = makeRepoWithOrigin(root);
  const env = { CLAUDE_WORKSPACE_ROOT: root };

  const noSlug = spawnHarness(script, ['new', repo], { env });
  assert.notEqual(noSlug.status, 0);
  assert.match(noSlug.stderr, /usage:.*--base/s);

  const unknown = spawnHarness(script, ['frobnicate'], { env });
  assert.notEqual(unknown.status, 0);
  assert.match(`${unknown.stdout}\n${unknown.stderr}`, /usage:.*--base/s);
});
