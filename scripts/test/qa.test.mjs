// node --test scripts/test/qa.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isolatedEnv, spawnHarness, tempDir } from './_spawn.mjs';
import { acquireSuiteLock, discoverGates, failLines, gateVerdict, holderState, lockDir, procStart, releaseOnExit, takeOver } from '../qa.mjs';

const qaScript = join(dirname(fileURLToPath(import.meta.url)), '..', 'qa.mjs');
const clockShift = join(dirname(qaScript), 'clock-shift.mjs');

function repo(files) {
  const r = tempDir('qa-');
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(r, f, '..'), { recursive: true });
    writeFileSync(join(r, f), body);
  }
  return r;
}
const names = (r) => discoverGates(r).map((g) => g.name);

test('marker files give claude-config-style repos their gates', () => {
  const r = repo({
    'scripts/test/a.test.mjs': '',
    'scripts/verify-frontmatter.mjs': '',
    'scripts/harness-map.mjs': '',
    'scripts/audit.mjs': '',
  });
  const gates = discoverGates(r);
  assert.deepEqual(gates.map((g) => g.name), ['test', 'frontmatter', 'harness-map', 'stamps']);
  assert.equal(gates[3].cmd, 'node scripts/audit.mjs --stamps');
  assert.equal(gates[0].cmd, 'node --test "scripts/test/*.test.mjs"');
  assert.equal(gates[1].cmd, 'node scripts/verify-frontmatter.mjs');
  assert.equal(gates[2].cmd, 'node scripts/harness-map.mjs check');
});

test('scripts/test without any *.test.mjs yields no test gate', () => {
  assert.deepEqual(names(repo({ 'scripts/test/_spawn.mjs': '' })), []);
});

test('justfile check and package.json still win over markers', () => {
  const markers = { 'scripts/test/a.test.mjs': '', 'scripts/harness-map.mjs': '' };
  assert.deepEqual(names(repo({ ...markers, justfile: 'check:\n  echo' })), ['check']);
  assert.deepEqual(names(repo({ ...markers, 'package.json': '{"scripts":{"test":"x"}}' })), ['test']);
  assert.equal(discoverGates(repo({ ...markers, 'package.json': '{"scripts":{"test":"x"}}' }))[0].cmd, 'pnpm test');
});

test('a Bun repo (bun.lock or bun.lockb) runs its scripts with bun run', () => {
  const pkg = '{"scripts":{"lint":"x","test":"y"}}';
  for (const lock of ['bun.lock', 'bun.lockb']) {
    const cmds = discoverGates(repo({ 'package.json': pkg, [lock]: '' })).map((g) => g.cmd);
    assert.deepEqual(cmds, ['bun run lint', 'bun run test']);
  }
});

test('a node --test gate with no "tests N" (N>=1) line fails even on exit 0', () => {
  const g = { name: 'test', cmd: 'node --test "scripts/test/*.test.mjs"' };
  assert.equal(gateVerdict(g, 0, 'ℹ tests 0\nℹ pass 0\n').ok, false);
  assert.match(gateVerdict(g, 0, 'ℹ tests 0\n').reason, /tests/);
  assert.equal(gateVerdict(g, 0, 'nothing here').ok, false);
  assert.equal(gateVerdict(g, 0, 'ℹ tests 12\nℹ pass 12\n').ok, true);
  assert.equal(gateVerdict(g, 1, 'ℹ tests 12\n').ok, false);
  // a passing test titled "tests 0 ..." must not be read as the summary line
  assert.equal(gateVerdict(g, 0, '✔ tests 0 edge cases (1ms)\nℹ tests 3\nℹ pass 3\n').ok, true);
  assert.equal(gateVerdict(g, 0, '# tests 4\n# pass 4\n').ok, true);
  assert.equal(gateVerdict({ name: 'lint', cmd: 'pnpm lint' }, 0, '').ok, true);
});

/** Every `run:` step of a workflow: `cmd` is the line itself, or a `run: |` block's first line, minus a redirect or `||` tail; `block` is every non-blank line of a `run: |` block, trimmed (null for a one-line step). */
function ciRunSteps(yml) {
  const lines = yml.split(/\r?\n/);
  const steps = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*(?:- )?)run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let cmd = m[2].trim();
    let block = null;
    if (/^[|>][+-]?$/.test(cmd)) {
      const keyIndent = m[1].length;
      block = [];
      for (const l of lines.slice(i + 1)) {
        if (l.trim() && l.length - l.trimStart().length <= keyIndent) break;
        if (l.trim()) block.push(l.trim());
      }
      cmd = block[0] ?? '';
    }
    steps.push({ cmd: cmd.replace(/\s*(?:\|\||>).*$/, '').trim(), block });
  }
  return steps;
}
/** ci.yml's "Test suite" block, line for line: qa.mjs runs only its first command; the `tests N` guard is gateVerdict's job. */
const TEST_SUITE_BLOCK = [
  'node --test "scripts/test/*.test.mjs" > test-output.txt 2>&1 || {',
  'cat test-output.txt',
  'exit 1',
  '}',
  'cat test-output.txt',
  "grep -qE '^ℹ tests [1-9]' test-output.txt || {",
  'echo "::error::No tests ran — the glob matched nothing."',
  'exit 1',
  '}',
];
/** Parity of qa's gate commands with a workflow: the same commands in order, and the multi-line block unchanged. */
function assertCiParity(yml, gates) {
  const steps = ciRunSteps(yml);
  assert.deepEqual(gates, steps.map((s) => s.cmd), 'ci.yml run steps differ from qa.mjs gates: change both together');
  assert.deepEqual(steps.filter((s) => s.block).map((s) => s.block), [TEST_SUITE_BLOCK], 'a ci.yml `run: |` block changed: update TEST_SUITE_BLOCK in qa.test.mjs (and qa.mjs if a command changed)');
}
const ciPath = join(dirname(qaScript), '..', '.github', 'workflows', 'ci.yml');
const qaCmds = () => discoverGates(join(dirname(qaScript), '..')).map((g) => g.cmd);

test('qa gates for this repo run exactly the commands ci.yml runs (#395)', () => {
  const ci = readFileSync(ciPath, 'utf8');
  assert.ok(ciRunSteps(ci).length >= 4);
  assertCiParity(ci, qaCmds());
});

test('the CI-parity extraction sees every kind of run step, so any CI change breaks parity (#413)', () => {
  const ci = readFileSync(ciPath, 'utf8');
  const gates = qaCmds();
  const parity = (yml) => {
    try {
      assertCiParity(yml, gates);
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(parity(ci), true);
  for (const step of ['npx prettier --check .', 'bash x.sh', 'pnpm test', 'node -e "1"']) {
    assert.equal(parity(`${ci}\n      - name: extra\n        run: ${step}\n`), false, step);
    assert.equal(parity(`${ci}\n      - name: extra\n        run: |\n          ${step}\n          echo done\n`), false, `block ${step}`);
  }
  const fm = 'node scripts/verify-frontmatter.mjs';
  const hm = 'node scripts/harness-map.mjs check';
  assert.ok(ci.includes(fm) && ci.includes(hm));
  assert.equal(parity(`${ci}\n      - run: node scripts/new.mjs\n`), false, 'added node step');
  assert.equal(parity(ci.replace(`      - name: Harness map matches the repo\n        run: ${hm}\n`, '')), false, 'removed node step');
  assert.equal(parity(ci.replace(fm, '@@').replace(hm, fm).replace('@@', hm)), false, 'reordered node steps');
});

test('the CI-parity test notices a change inside the multi-line "Test suite" block (#425)', () => {
  const ci = readFileSync(ciPath, 'utf8');
  const gates = qaCmds();
  const parity = (yml) => {
    try {
      assertCiParity(yml, gates);
      return true;
    } catch {
      return false;
    }
  };
  const guard = ci.split(/\r?\n/).find((l) => l.includes('grep -qE'));
  assert.ok(guard, 'ci.yml has the grep -qE guard');
  const indent = guard.match(/^\s*/)[0];
  assert.equal(parity(ci), true);
  assert.equal(parity(ci.replace(guard, `${indent}npx x\n${guard}`)), false, 'npx x added inside the block');
  assert.equal(parity(ci.replace(guard, `${guard}\n${indent}npx x`)), false, 'npx x appended inside the block');
  assert.equal(parity(ci.replace(`${guard}\n`, '')), false, 'guard line removed');
  assert.equal(parity(ci.replace(guard, guard.replace('grep -qE', 'grep -q'))), false, 'guard weakened');
  // a sibling key of `run:` (same indent) ends the block: it is not a command line
  const all = ci.split(/\r?\n/);
  const end = all.indexOf(`${indent}}`, all.indexOf(guard));
  assert.ok(end > 0, 'the block closes with a } line');
  const withEnv = [...all.slice(0, end + 1), `${indent.slice(2)}env:`, `${indent}CI: 1`, ...all.slice(end + 1)].join('\n');
  assert.equal(parity(withEnv), true, 'env: after the block');
});

test('the pre-#413 extraction cannot see an added step, so the mutation case needs the all-steps one (#425)', () => {
  const legacy = (yml) => [...yml.matchAll(/^\s+(?:run: |)(node (?:--test|scripts\/)[^\n>]*?)\s*(?:>.*)?$/gm)].map((m) => m[1].trim());
  const ci = readFileSync(ciPath, 'utf8');
  const added = `${ci}\n      - run: node scripts/new.mjs\n`;
  assert.deepEqual(legacy(added), legacy(ci), 'the old extraction reads the added node step as no change');
  assert.notDeepEqual(ciRunSteps(added).map((s) => s.cmd), qaCmds());
});

test('CLI: the real audit.mjs --stamps on a stale-stamp repo goes red and its finding reaches the console (#425)', () => {
  const real = pathToFileURL(join(dirname(qaScript), 'audit.mjs')).href;
  // The fixture's audit.mjs aims the real script at the fixture as --repo and imports it, so qa's own gate command runs the real stamp check.
  const shim = `process.argv.push('--repo', process.cwd());
await import(${JSON.stringify(real)});
`;
  const fixture = (stamp) => repo({ '.git': '', 'scripts/audit.mjs': shim, 'agents/ROUTING.md': `rule (verified: 2026-08, ${stamp})\n` });
  const run = (r) => spawnHarness(qaScript, [r], { env: { CLAUDE_QA_LOCK_DIR: join(tempDir('qa-lock-'), 'lock') } });
  const stale = run(fixture('Opus 4.7'));
  const out = `${stale.stdout}${stale.stderr}`;
  assert.equal(stale.status, 1, out);
  assert.match(out, /EXIT:1 stamps/);
  const finding = /^ {2}agents\/ROUTING\.md:1 names Opus 4\.7, older than the current opus (\S+) in prices\.json/m.exec(out);
  assert.ok(finding, out);
  // The fresh stamp is the generation the finding names, so a newer opus in prices.json does not break this test.
  const clean = run(fixture(`Opus ${finding[1]}`));
  assert.equal(clean.status, 0, `${clean.stdout}${clean.stderr}`);
});

test('failLines: the stamps gate keeps every non-blank line, other gates only failure-looking ones, both capped at 40 (#425)', () => {
  const stamps = { name: 'stamps' };
  assert.deepEqual(failLines(stamps, 'a.md:1 names X 1\n\n  \nb.md:2 names Y 2\n'), ['a.md:1 names X 1', 'b.md:2 names Y 2']);
  const other = { name: 'test' };
  assert.deepEqual(failLines(other, 'ok line\nboom: Error here\n✕ case\n× case2\n✗ case3\nFAILED x\nfine\n'), ['boom: Error here', '✕ case', '× case2', '✗ case3', 'FAILED x']);
  assert.deepEqual(failLines(other, 'all good\n'), []);
  // a crashed audit prints a stack trace, not findings: the stamps gate still shows it (non-stamp noise), capped
  const crash = ['file:///x/audit.mjs:9', 'throw new Error("boom")', ...Array.from({ length: 60 }, (_, i) => `    at frame${i}`)].join('\n');
  const shown = failLines(stamps, crash);
  assert.equal(shown.length, 40);
  assert.equal(shown[0], 'file:///x/audit.mjs:9');
  assert.equal(shown[39], '    at frame37');
  assert.equal(failLines(other, Array.from({ length: 60 }, (_, i) => `error ${i}`).join('\n')).length, 40);
});

test('CLI: a red non-stamps gate still prints only its failure-looking lines (#413)', () => {
  const body = "console.log('harmless info');console.log('boom: error here');process.exit(1);";
  const r = spawnHarness(qaScript, [repo({ '.git': '', 'scripts/verify-frontmatter.mjs': body })], { env: { CLAUDE_QA_LOCK_DIR: join(tempDir('qa-lock-'), 'lock') } });
  const out = `${r.stdout}${r.stderr}`;
  assert.ok(out.includes('  boom: error here'), out);
  assert.ok(!out.includes('harmless info'), out);
});

test('CLI --list prints the marker gates (main guard does not make the script a no-op)', () => {
  const r = spawnHarness(qaScript, [repo({ '.git': '', 'scripts/test/a.test.mjs': '', 'scripts/verify-frontmatter.mjs': '', 'scripts/harness-map.mjs': '' }), '--list']);
  assert.equal(r.status, 0);
  const out = `${r.stdout}${r.stderr}`;
  for (const n of ['test:', 'frontmatter:', 'harness-map:']) assert.ok(out.includes(n), out);
});

// ---- suite lock (#384) -------------------------------------------------------------

/** A pid that was real a moment ago and has exited. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const ownerOf = (dir) => JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8'));
/** A lock dir left behind by `owner`, as a crashed run leaves it. */
function staleLock(owner) {
  const dir = join(tempDir('qa-lock-'), 'lock');
  mkdirSync(dir);
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ repo: 'C:/gone', session: 'gone', since: 1, ...owner }));
  return dir;
}
/** A marker repo whose only gate appends `gate <epoch ms>` to $QA_ORDER_FILE and exits `code`. */
const orderRepo = (code = 0) =>
  repo({
    '.git': '',
    'scripts/verify-frontmatter.mjs': `import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.QA_ORDER_FILE, 'gate ' + Date.now() + '\\n');\nprocess.exit(${code});\n`,
  });

test('lockDir is ~/.claude/qa-lock unless CLAUDE_QA_LOCK_DIR names a private one', () => {
  const before = process.env.CLAUDE_QA_LOCK_DIR;
  try {
    delete process.env.CLAUDE_QA_LOCK_DIR;
    assert.equal(lockDir(), join(homedir(), '.claude', 'qa-lock'));
    process.env.CLAUDE_QA_LOCK_DIR = join('x', 'private');
    assert.equal(lockDir(), join('x', 'private'));
  } finally {
    if (before === undefined) delete process.env.CLAUDE_QA_LOCK_DIR;
    else process.env.CLAUDE_QA_LOCK_DIR = before;
  }
});

test('procStart reads a live process start token, stable across reads, and null for a dead pid', () => {
  const mine = procStart(process.pid);
  assert.ok(typeof mine === 'string' && mine.length > 0, String(mine));
  assert.equal(procStart(process.pid), mine);
  assert.equal(procStart(deadPid()), null);
});

test('holderState: a dead pid is dead, a live pid with another start time is reused, a matching one is alive', () => {
  assert.equal(holderState({ pid: deadPid(), start: '1' }), 'dead');
  assert.equal(holderState({ pid: process.pid, start: 'not-its-start' }), 'reused');
  assert.equal(holderState({ pid: process.pid, start: procStart(process.pid) }), 'alive');
  assert.equal(holderState({ pid: process.pid, start: null }), 'alive', 'an unknown start time cannot prove reuse');
});

test('acquireSuiteLock on a free lock holds it at once, records the holder and releases it', async () => {
  const dir = join(tempDir('qa-lock-'), 'lock');
  const lines = [];
  const lock = await acquireSuiteLock({ dir, repo: 'C:/r', session: 'impl_issue_x-1', log: (l) => lines.push(l) });
  const o = ownerOf(dir);
  assert.deepEqual([o.pid, o.start, o.repo, o.session], [process.pid, procStart(process.pid), 'C:/r', 'impl_issue_x-1']);
  assert.equal(lock.holder, null);
  assert.ok(lock.waitedMs < 5000, String(lock.waitedMs));
  assert.deepEqual(lines, []);
  await lock.release();
  assert.equal(existsSync(dir), false);
});

test('a lock whose holder pid is dead, or alive but reused, is taken over (#384)', async () => {
  for (const [owner, why] of [
    [{ pid: deadPid(), start: '1' }, 'dead'],
    [{ pid: process.pid, start: 'not-its-start' }, 'reused'],
  ]) {
    const dir = staleLock(owner);
    const lines = [];
    const lock = await acquireSuiteLock({ dir, repo: 'C:/r', session: 's', log: (l) => lines.push(l), pollMs: 20 });
    assert.equal(ownerOf(dir).start, procStart(process.pid), why);
    assert.equal(lines.filter((l) => l.includes(`took over from pid ${owner.pid}`) && l.includes(why)).length, 1, lines.join('\n'));
    await lock.release();
    assert.equal(existsSync(dir), false, why);
  }
});

test('an ownerless lock dir and a takeover mutex, both crash-left long ago, are broken', async () => {
  const dir = join(tempDir('qa-lock-'), 'lock');
  const old = new Date(Date.now() - 120_000);
  for (const d of [dir, `${dir}.takeover`]) {
    mkdirSync(d);
    utimesSync(d, old, old);
  }
  const lines = [];
  const lock = await acquireSuiteLock({ dir, repo: 'C:/r', session: 's', log: (l) => lines.push(l), pollMs: 20 });
  assert.equal(ownerOf(dir).pid, process.pid);
  assert.equal(existsSync(`${dir}.takeover`), false);
  assert.equal(lines.filter((l) => l.includes('took over from pid ?')).length, 1, lines.join('\n'));
  await lock.release();
});

test('release leaves a lock that is no longer its own', async () => {
  const dir = join(tempDir('qa-lock-'), 'lock');
  const lock = await acquireSuiteLock({ dir, repo: 'C:/r', session: 's', log: () => {} });
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: 1, start: 'other', repo: 'C:/o', session: 'o', since: 2 }));
  await lock.release();
  assert.equal(ownerOf(dir).repo, 'C:/o');
});

test('acquiring and arming the exit release install no SIGINT/SIGTERM listener, so Ctrl+C keeps its default stop', async () => {
  const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
  const dir = join(tempDir('qa-lock-'), 'lock');
  const lock = await acquireSuiteLock({ dir, repo: 'C:/r', session: 's', log: () => {} });
  const proc = new EventEmitter();
  releaseOnExit(lock, proc);
  assert.deepEqual([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')], before);
  assert.deepEqual(proc.eventNames(), ['exit']);
  await lock.release();
});

test('a lock left by a killed holder is taken over', async () => {
  const dir = join(tempDir('qa-lock-'), 'lock');
  const code = `import(${JSON.stringify(pathToFileURL(qaScript).href)}).then(async (m) => {
    await m.acquireSuiteLock({ dir: ${JSON.stringify(dir)}, repo: 'C:/killed' });
    process.stdout.write('held\\n');
    setInterval(() => {}, 1000);
  });`;
  const holder = spawn(process.execPath, ['-e', code], { env: isolatedEnv(tempDir('qa-killed-home-')) });
  await new Promise((res, rej) => {
    holder.stdout.on('data', (d) => String(d).includes('held') && res());
    holder.on('close', () => rej(new Error('holder exited before holding')));
  });
  const closed = new Promise((res) => holder.on('close', res));
  holder.kill('SIGKILL');
  await closed;
  const lines = [];
  const lock = await acquireSuiteLock({ dir, repo: 'C:/r', session: 's', log: (l) => lines.push(l), pollMs: 20 });
  assert.equal(ownerOf(dir).pid, process.pid);
  assert.equal(lines.filter((l) => l.includes(`took over from pid ${holder.pid}`)).length, 1, lines.join('\n'));
  await lock.release();
});

test('the exit fallback releases a lock that main never released', async () => {
  const dir = join(tempDir('qa-lock-'), 'lock');
  const lock = await acquireSuiteLock({ dir, repo: 'C:/r', session: 's', log: () => {} });
  const proc = Object.assign(new EventEmitter(), { exit: () => {} });
  releaseOnExit(lock, proc);
  proc.emit('exit', 1);
  assert.equal(existsSync(dir), false);
});

test('procStart bounds the start-time spawn with a timeout, and a timed-out or failed read is null (the holder counts as alive)', () => {
  for (const platform of ['win32', 'darwin']) {
    let opts;
    const hung = (_cmd, _argv, o) => ((opts = o), { status: null, stdout: '', error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
    assert.equal(procStart(process.pid, hung, platform), null, platform);
    assert.ok(Number.isFinite(opts.timeout) && opts.timeout > 0 && opts.timeout <= 30_000, `${platform}: ${opts.timeout}`);
    assert.equal(procStart(process.pid, () => ({ status: 0, stdout: ' 123\n' }), platform), '123', platform);
  }
  assert.equal(holderState({ pid: process.pid, start: 'x' }, () => null), 'alive');
});

test('CLI: a run queues behind a live holder, names it once, logs the wait and runs after the release (#384)', async () => {
  const dir = join(tempDir('qa-lock-'), 'lock');
  const holderHome = tempDir('qa-holder-home-');
  mkdirSync(join(holderHome, '.claude', 'sessions'), { recursive: true });
  writeFileSync(join(holderHome, '.claude', 'sessions', '4242.json'), JSON.stringify({ pid: 4242, name: 'impl_issue_demo-1' }));
  const HOLD_MS = 5000;
  const code = `import(${JSON.stringify(pathToFileURL(qaScript).href)}).then(async (m) => {
    const lock = await m.acquireSuiteLock({ dir: ${JSON.stringify(dir)}, repo: 'C:/holder-repo' });
    process.stdout.write('held\\n');
    setTimeout(async () => { const t = Date.now(); await lock.release(); process.stdout.write('released ' + t + '\\n'); }, ${HOLD_MS});
  });`;
  const holder = spawn(process.execPath, ['-e', code], { env: isolatedEnv(holderHome, { CLAUDE_PID: '4242' }) });
  let holderOut = '';
  let holderErr = '';
  holder.stderr.on('data', (d) => (holderErr += d));
  const done = new Promise((res) => holder.on('close', res));
  await new Promise((res, rej) => {
    holder.stdout.on('data', (d) => {
      holderOut += d;
      if (holderOut.includes('held')) res();
    });
    holder.on('close', () => rej(new Error(`holder exited before holding: ${holderErr}`)));
  });

  const home = tempDir('qa-waiter-home-');
  const order = join(tempDir('qa-order-'), 'order.txt');
  writeFileSync(order, '');
  const r = spawnHarness(qaScript, [orderRepo(0)], { home, env: { CLAUDE_QA_LOCK_DIR: dir, QA_ORDER_FILE: order } });
  await done;
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, out);
  const waits = out.split(/\r?\n/).filter((l) => l.startsWith('qa-lock: waiting on'));
  assert.equal(waits.length, 1, out);
  assert.match(waits[0], new RegExp(`pid ${holder.pid}, repo C:/holder-repo, session impl_issue_demo-1`));
  const released = Number(/released (\d+)/.exec(holderOut)?.[1]);
  const gateAt = Number(/gate (\d+)/.exec(readFileSync(order, 'utf8'))?.[1]);
  assert.ok(released > 0 && gateAt >= released, `gate ran at ${gateAt}, holder released at ${released}`);
  const logs = readdirSync(join(home, '.claude', 'qa-logs'));
  assert.equal(logs.length, 1, logs.join(','));
  const head = readFileSync(join(home, '.claude', 'qa-logs', logs[0]), 'utf8').split(/\r?\n/)[0];
  const waited = Number(/^qa-lock: waited (\d+\.\d) s/.exec(head)?.[1]);
  assert.ok(waited > 0, head);
  assert.equal(existsSync(dir), false, 'the waiter released the lock on exit');
});

test('CLI: a failing gate still releases the lock', () => {
  const dir = join(tempDir('qa-lock-'), 'lock');
  const order = join(tempDir('qa-order-'), 'order.txt');
  const r = spawnHarness(qaScript, [orderRepo(3)], { env: { CLAUDE_QA_LOCK_DIR: dir, QA_ORDER_FILE: order } });
  assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
  assert.match(readFileSync(order, 'utf8'), /^gate \d+/);
  assert.equal(existsSync(dir), false);
});

test('CLI --list takes no lock', () => {
  const dir = staleLock({ pid: process.pid, start: procStart(process.pid) });
  const r = spawnHarness(qaScript, [orderRepo(0), '--list'], { env: { CLAUDE_QA_LOCK_DIR: dir }, timeout: 20_000 });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.doesNotMatch(`${r.stdout}`, /qa-lock/);
});

test('coverageLines quotes istanbul summary and table lines, never a test name holding Lines: (#499)', async () => {
  const { coverageLines } = await import('../qa.mjs');
  const out = [
    '# Subtest: failLines: prints the failing test',
    'ok 981 - failLines: prints the failing test',
    'Statements   : 95.2% ( 100/105 )',
    'Branches     : Unknown% ( 0/0 )',
    'File      | % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s',
    'All files |   95.2  |   90    |  100    |  95.2   |',
    ' src/a.ts |   95.2  |   90    |  100    |  95.2   | 12',
  ].join('\n');
  assert.deepEqual(coverageLines(out), [
    'Statements   : 95.2% ( 100/105 )',
    'Branches     : Unknown% ( 0/0 )',
    'File      | % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s',
    'All files |   95.2  |   90    |  100    |  95.2   |',
  ]);
});

test('takeOver: a waiter that saw a stale mutex does not delete a newer one taken in between (#393)', async () => {
  const dir = join(tempDir('qa-lock-'), 'lock');
  const mutex = `${dir}.takeover`;
  const old = new Date(Date.now() - 120_000);
  mkdirSync(mutex);
  utimesSync(mutex, old, old);
  // the interleaving: this waiter stat'd the old mutex; another broke it and a third took a fresh one
  const between = () => {
    rmSync(mutex, { recursive: true });
    mkdirSync(mutex);
  };
  assert.equal(await takeOver(dir, { id: 'x' }, { afterStaleStat: between }), false);
  assert.equal(existsSync(mutex), true, 'the newer mutex survived');
});

test('procStart reads ps lstart under a fixed TZ and locale, so waiters in other zones agree (#393)', () => {
  let seen;
  const fake = (cmd, argv, opts) => {
    seen = { cmd, argv, env: opts.env };
    return { status: 0, stdout: 'Mon Nov 13 10:00:00 2026\n' };
  };
  assert.equal(procStart(42, fake, 'darwin'), 'Mon Nov 13 10:00:00 2026');
  assert.deepEqual([seen.cmd, seen.argv], ['ps', ['-o', 'lstart=', '-p', '42']]);
  assert.equal(seen.env.TZ, 'UTC');
  assert.equal(seen.env.LC_ALL, 'C');
});

test('waitedMs excludes the run\'s own start-time read (#393)', async () => {
  const dir = join(tempDir('qa-lock-'), 'lock');
  const slow = () => {
    const end = Date.now() + 300;
    while (Date.now() < end); // a slow start-time read
    return 'tok';
  };
  const lock = await acquireSuiteLock({ dir, repo: 'C:/r', session: 's', log: () => {}, startOf: slow });
  assert.ok(lock.waitedMs < 150, String(lock.waitedMs));
  await lock.release();
});

// ---- verdict stamp and clock shift (#386) ---------------------------------------------

/** A git repo committed with `files`, on main: → its dir. */
function gitRepo(files) {
  const r = repo(files);
  const g = (...a) => execFileSync('git', ['-C', r, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('add', '-A');
  g('commit', '-q', '-m', 'root');
  return r;
}
const headOf = (r) => execFileSync('git', ['-C', r, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const commonDirOf = (r) => resolve(r, execFileSync('git', ['-C', r, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim());
const stampOf = (r, sha = headOf(r)) => {
  const f = join(commonDirOf(r), 'qa-stamps', `${sha}.json`);
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
};
/** qa.mjs on `r` with a private lock, no inherited NODE_OPTIONS (the suite may itself run shifted)
 *  and no NODE_TEST_CONTEXT (it would turn a nested `node --test` into a silent subtest stream). */
const QA_ENV = () => ({ CLAUDE_QA_LOCK_DIR: join(tempDir('qa-lock-'), 'lock'), NODE_OPTIONS: '', NODE_TEST_CONTEXT: undefined });
const qaRun = (r, ...args) => spawnHarness(qaScript, [r, ...args], { env: QA_ENV(), timeout: 120_000 });
const GATE = (code) => `process.exit(${code});\n`;
// The real clock: the shift preload leaves performance alone.
const realNow = () => performance.timeOrigin + performance.now();

test('CLI #386: a full run on a clean tree stamps PASS keyed by HEAD in the git common dir', () => {
  const r = gitRepo({ 'scripts/verify-frontmatter.mjs': GATE(0) });
  const run = qaRun(r);
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  const s = stampOf(r);
  assert.equal(s?.verdict, 'PASS', `${run.stdout}${run.stderr}`);
  assert.equal(s.sha, headOf(r));
  assert.match(`${run.stdout}${run.stderr}`, new RegExp(`qa-stamp: PASS ${headOf(r)}`));
});

test('CLI #386: a red gate stamps FAIL; a later green run of the same HEAD restamps PASS', () => {
  const r = gitRepo({ 'scripts/verify-frontmatter.mjs': GATE(1) });
  assert.equal(qaRun(r).status, 1);
  assert.equal(stampOf(r)?.verdict, 'FAIL');
  // Same commit, a gate that now passes (an ignored env file it reads): the newest verdict wins.
  const fixed = gitRepo({ 'scripts/verify-frontmatter.mjs': `process.exit(process.env.QA_GREEN ? 0 : 1);\n` });
  const env = QA_ENV();
  assert.equal(spawnHarness(qaScript, [fixed], { env }).status, 1);
  assert.equal(stampOf(fixed)?.verdict, 'FAIL');
  assert.equal(spawnHarness(qaScript, [fixed], { env: { ...env, QA_GREEN: '1' } }).status, 0);
  assert.equal(stampOf(fixed)?.verdict, 'PASS');
});

test('CLI #386: a dirty tree, an untracked file, a --gate subset and a non-git dir get no stamp', () => {
  const dirty = gitRepo({ 'scripts/verify-frontmatter.mjs': GATE(0), 'a.txt': 'a' });
  writeFileSync(join(dirty, 'a.txt'), 'b');
  const d = qaRun(dirty);
  assert.equal(d.status, 0);
  assert.equal(stampOf(dirty), null);
  assert.match(`${d.stdout}${d.stderr}`, /qa-stamp: none \(the tree is not clean/);
  const untracked = gitRepo({ 'scripts/verify-frontmatter.mjs': GATE(0) });
  writeFileSync(join(untracked, 'new.txt'), 'x');
  assert.equal(qaRun(untracked).status, 0);
  assert.equal(stampOf(untracked), null);
  const subset = gitRepo({ 'scripts/verify-frontmatter.mjs': GATE(0), 'scripts/harness-map.mjs': GATE(0) });
  const s = qaRun(subset, '--gate', 'frontmatter');
  assert.equal(s.status, 0);
  assert.equal(stampOf(subset), null);
  assert.match(`${s.stdout}${s.stderr}`, /qa-stamp: none \(--gate/);
  const plain = qaRun(repo({ '.git': '', 'scripts/verify-frontmatter.mjs': GATE(0) }));
  assert.equal(plain.status, 0, `${plain.stdout}${plain.stderr}`);
  assert.match(`${plain.stdout}${plain.stderr}`, /qa-stamp: none \(not a git checkout/);
});

test('CLI #386: a run whose gate moves HEAD or dirties the tree stamps nothing', () => {
  // The gate commits: HEAD moves under the run, so neither the old nor the new HEAD was what ran.
  const moved = gitRepo({
    'scripts/verify-frontmatter.mjs': `import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'mid-run']);\n`,
  });
  const start = headOf(moved);
  const m = qaRun(moved);
  assert.equal(m.status, 0, `${m.stdout}${m.stderr}`);
  assert.notEqual(headOf(moved), start);
  assert.match(`${m.stdout}${m.stderr}`, new RegExp(`qa-stamp: none \\(HEAD or the tree changed during the run: now ${headOf(moved)}\\)`));
  assert.equal(stampOf(moved, start), null);
  assert.equal(stampOf(moved), null);
  // The gate leaves an untracked file: the tree the stamp would name is not the one on disk.
  const dirtied = gitRepo({ 'scripts/verify-frontmatter.mjs': `import { writeFileSync } from 'node:fs';\nwriteFileSync('left-behind.txt', 'x');\n` });
  const d = qaRun(dirtied);
  assert.equal(d.status, 0, `${d.stdout}${d.stderr}`);
  assert.match(`${d.stdout}${d.stderr}`, /qa-stamp: none \(HEAD or the tree changed during the run: the tree is not clean/);
  assert.equal(stampOf(dirtied), null);
});

test('CLI #386: a run in a linked worktree stamps into the shared common dir', () => {
  const r = gitRepo({ 'scripts/verify-frontmatter.mjs': GATE(0) });
  const wt = join(tempDir('qa-wt-'), 'wt');
  execFileSync('git', ['-C', r, 'worktree', 'add', '-q', '-b', 'feat/x', wt]);
  assert.equal(qaRun(wt).status, 0);
  assert.equal(commonDirOf(wt), commonDirOf(r));
  assert.equal(stampOf(r, headOf(wt))?.verdict, 'PASS');
});

test('#386: the clock-shift preload moves now by +365 days and leaves explicit dates alone', () => {
  const probe = join(tempDir('qa-shift-'), 'probe.mjs');
  writeFileSync(probe, `import fs from 'node:fs';
    const real = performance.timeOrigin + performance.now();
    const days = (t) => Math.round((t - real) / 864e5);
    console.log(JSON.stringify({
      now: days(Date.now()), ctor: days(new Date().getTime()), call: days(Date.parse(Date())),
      fixed: new Date(0).getTime(), utc: Date.UTC(2000, 0, 1), parse: Date.parse('2000-01-01T00:00:00Z'),
      inst: new Date() instanceof Date, statInst: fs.statSync('.').mtime instanceof Date,
      sub: (class D extends Date {}).prototype instanceof Date && new (class D extends Date {})(5).getTime(),
    }));`);
  const r = spawnHarness(probe, [], { env: { NODE_OPTIONS: `--import=${pathToFileURL(clockShift).href}` } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { now: 365, ctor: 365, call: 365, fixed: 0, utc: 946684800000, parse: 946684800000, inst: true, statInst: true, sub: 5 });
});

test('#386: under the clock-shift preload, files are dated by the shifted clock, read and written alike', () => {
  // A process a year ahead must see the file it just wrote as new, or a hook that prunes week-old
  // state deletes its own write; utimes takes the shifted clock's dates and stat returns them.
  const dir = tempDir('qa-shift-fs-');
  const probe = join(dir, 'probe.mjs');
  writeFileSync(probe, `import fs, { statSync, utimesSync } from 'node:fs';
    import { stat, utimes } from 'node:fs/promises';
    const f = ${JSON.stringify(join(dir, 'f'))};
    const min = (ms) => Math.round(ms / 60000);
    fs.writeFileSync(f, 'x');
    const out = { fresh: min(Date.now() - statSync(f).mtimeMs), freshDate: min(Date.now() - statSync(f).mtime.getTime()) };
    out.lstat = min(Date.now() - fs.lstatSync(f).mtimeMs);
    out.fstat = min(Date.now() - fs.fstatSync(fs.openSync(f, 'r')).mtimeMs);
    out.none = fs.statSync(f + '.none', { throwIfNoEntry: false }) === undefined;
    utimesSync(f, new Date(Date.now() - 8 * 864e5), new Date(Date.now() - 8 * 864e5));
    out.days = Math.round((Date.now() - statSync(f).mtimeMs) / 864e5);
    out.atimeDays = Math.round((Date.now() - statSync(f).atime.getTime()) / 864e5);
    utimesSync(f, (Date.now() - 2 * 864e5) / 1000, (Date.now() - 2 * 864e5) / 1000);
    out.secs = Math.round((Date.now() - statSync(f).mtimeMs) / 864e5);
    await utimes(f, new Date(Date.now() - 3 * 864e5), new Date(Date.now() - 3 * 864e5));
    out.promise = Math.round((Date.now() - (await stat(f)).mtimeMs) / 864e5);
    out.cb = await new Promise((res) => fs.stat(f, (e, s) => res(Math.round((Date.now() - s.mtimeMs) / 864e5))));
    out.big = typeof statSync(f, { bigint: true }).mtimeMs === 'bigint' && Math.round((Date.now() - Number(statSync(f, { bigint: true }).mtimeMs)) / 864e5);
    console.log(JSON.stringify(out));`);
  const r = spawnHarness(probe, [], { env: { NODE_OPTIONS: `--import=${pathToFileURL(clockShift).href}` } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { fresh: 0, freshDate: 0, lstat: 0, fstat: 0, none: true, days: 8, atimeDays: 8, secs: 2, promise: 3, cb: 3, big: 3 });
  // On disk the file keeps this process's clock: 3 days before its now (the real one, unless
  // this suite itself runs shifted, when its stat is shifted too).
  assert.equal(Math.round((Date.now() - statSync(join(dir, 'f')).mtimeMs) / 864e5), 3);
});

test('#386: the verdict run repeats the test gate with the node clock shifted +365 days; a hard-coded date fails it', () => {
  // A token that expires 30 days from today, written into the test as a literal: green now, red in a year.
  const expires = new Date(realNow() + 30 * 864e5).toISOString().slice(0, 10);
  const dated = `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('token still valid', () => assert.ok(Date.now() < Date.parse('${expires}')));\n`;
  const r = gitRepo({ 'scripts/test/dated.test.mjs': dated });
  const run = qaRun(r);
  const out = `${run.stdout}${run.stderr}`;
  assert.equal(run.status, 1, out);
  assert.match(out, /^EXIT:0 test \(/m, 'the plain run is green');
  assert.match(out, /^EXIT:1 test\+365d \(/m, 'the shifted run is red');
  assert.equal(stampOf(r)?.verdict, 'FAIL');
  // A date-free test is green both ways.
  const plain = gitRepo({ 'scripts/test/ok.test.mjs': `import test from 'node:test';\ntest('ok', () => {});\n` });
  const ok = qaRun(plain);
  assert.equal(ok.status, 0, `${ok.stdout}${ok.stderr}`);
  assert.match(`${ok.stdout}${ok.stderr}`, /^EXIT:0 test\+365d \(/m);
  assert.equal(stampOf(plain)?.verdict, 'PASS');
});

test('#386: a --gate run never repeats the test gate shifted', () => {
  const r = gitRepo({ 'scripts/test/ok.test.mjs': `import test from 'node:test';\ntest('ok', () => {});\n` });
  const out = (x) => `${x.stdout}${x.stderr}`;
  assert.doesNotMatch(out(qaRun(r, '--gate', 'test')), /test\+365d/);
});
