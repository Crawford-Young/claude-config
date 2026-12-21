#!/usr/bin/env node
// qa.mjs — run a repo's quality gates with honest, compact output.
//
//   node qa.mjs [repo] [--gate <name>] [--list] [--changed [base]]
//
// --changed [base] is the worker inner loop (#494): only the test gate runs, scoped to the files
// changed against merge-base(base, HEAD) (base defaults to origin/main) plus uncommitted and
// untracked ones. Vitest: `vitest related --run`; Jest: `jest --findRelatedTests`; node:test
// marker repos: each changed scripts/test/*.test.mjs plus the test named after each changed
// source (name match only: a changed source with no same-named test gets a NOTE line). Every other
// gate prints a SKIP line. Changed code that no test covers is red, never green: nothing mapped exits 1
// (0 when only non-code files changed), and a scoped vitest/jest run needs a "Tests N passed" line.
// Put the repo before --changed (a following word is read as the base). The full gate, without
// --changed, is what counts before a PR.
//
// Gates come from the repo itself: a justfile `check` recipe when present,
// otherwise the package.json scripts among lint / typecheck / test / e2e,
// otherwise marker files (scripts/test/*.test.mjs, verify-frontmatter.mjs, harness-map.mjs, audit.mjs).
// Each gate runs FOREGROUND and unpiped; the full output goes to a log file
// and the console gets: an EXIT:<code> line per gate, failure lines on red,
// and all coverage metric lines on green. This replaces the old "pipe to
// tail eats the exit code" family of incidents at the source.
//
// Gate runs hold a machine-wide suite lock (#384), so parallel worktrees queue instead
// of racing each other's load: see acquireSuiteLock below. --list takes no lock.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { cleanHead, die, git, isBunRepo, isMain, log, parseArgs, qaStampFile, readIfExists, resolveRepo } from './lib.mjs';

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repo = resolveRepo(args._[0] || '.');
  const logDir = join(homedir(), '.claude', 'qa-logs');
  mkdirSync(logDir, { recursive: true });

  const gates = discoverGates(repo);
  if (args.list) {
    for (const g of gates) log(`${g.name}: ${g.cmd}`);
    process.exit(0);
  }
  let wanted = args.gate ? gates.filter((g) => g.name === args.gate) : gates;
  if (args.changed) {
    let files;
    try {
      files = changedFiles(repo, typeof args.changed === 'string' ? args.changed : 'origin/main');
    } catch (e) {
      die(e.message);
    }
    const plan = scopeGates(repo, wanted, files);
    if (plan.note) {
      log(plan.note);
      process.exit(plan.code);
    }
    for (const l of plan.skip) log(l);
    wanted = plan.run;
  }
  if (wanted.length === 0) die(args.gate ? `no gate named "${args.gate}" (have: ${gates.map((g) => g.name).join(', ')})` : `no gates discovered in ${repo}`);

  const lock = await acquireSuiteLock({ dir: lockDir(), repo });
  releaseOnExit(lock);
  const h = lock.holder;
  const waitLine = `qa-lock: waited ${(lock.waitedMs / 1000).toFixed(1)} s${h ? ` for pid ${h.pid}, repo ${h.repo}, session ${h.session}` : ''}\n`;

  // The verdict run (#386): a full run, no --gate or --changed, stamps HEAD when the tree is clean.
  const verdictRun = !args.gate && !args.changed;
  const before = verdictRun ? cleanHead(repo) : null;
  const runs = [...wanted];
  const testGate = verdictRun && wanted.find((g) => g.name === 'test');
  if (testGate) runs.push(shiftedGate(testGate));

  let failed = 0;
  const results = [];
  for (const g of runs) {
    if (g.name === 'e2e') await warnIfPortBusy();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logFile = join(logDir, `${basename(repo)}-${stamp}-${g.name}.log`);
    const env = g.nodeOptions ? { ...process.env, NODE_OPTIONS: g.nodeOptions } : process.env;
    const r = spawnSync(g.cmd, { cwd: repo, shell: true, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    writeFileSync(logFile, waitLine + out);
    const code = r.status ?? -1;
    log(`EXIT:${code} ${g.name} (${g.cmd}${g.nodeOptions ? ', node clock +365 d' : ''})`);
    const verdict = gateVerdict(g, code, out);
    results.push({ name: g.name, code, ok: verdict.ok });
    if (!verdict.ok) {
      failed++;
      if (verdict.reason) log(`  ${verdict.reason}`);
      const fails = failLines(g, out);
      for (const l of fails) log(`  ${l}`);
      log(`  FULL_LOG: ${logFile}`);
    } else {
      // All four coverage metrics, when the runner printed them — never quote fewer.
      for (const l of coverageLines(out)) log(`  ${l}`);
    }
  }
  log(`qa-stamp: ${verdictRun ? writeStamp(repo, before, failed === 0, results) : `none (${args.gate ? '--gate' : '--changed'} runs a subset; only the full run is a verdict)`}`);
  await lock.release();
  process.exit(failed === 0 ? 0 : 1);
}

// ---- verdict stamp and clock shift (#386) ------------------------------------------------

const CLOCK_SHIFT = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'clock-shift.mjs')).href;

/** The test gate again, under NODE_OPTIONS that preload clock-shift.mjs (node a year ahead). */
export function shiftedGate(gate, nodeOptions = process.env.NODE_OPTIONS) {
  const prev = (nodeOptions || '').trim();
  const opt = `--import=${CLOCK_SHIFT}`;
  return { ...gate, name: `${gate.name}+365d`, nodeOptions: prev.includes(opt) ? prev : `${prev} ${opt}`.trim() };
}

/** Stamp the verdict for `before`'s HEAD when the tree is clean and unchanged since the
 *  run began; → the console line's tail: `PASS <sha>`, `FAIL <sha>` or `none (<why>)`. */
function writeStamp(repo, before, pass, gates) {
  if (before.why) return `none (${before.why})`;
  const after = cleanHead(repo);
  if (after.sha !== before.sha) return `none (HEAD or the tree changed during the run: ${after.why ?? `now ${after.sha}`})`;
  const file = qaStampFile(repo, before.sha);
  if (!file) return 'none (the git common dir could not be read)';
  const verdict = pass ? 'PASS' : 'FAIL';
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ sha: before.sha, verdict, at: new Date().toISOString(), gates })}\n`);
    renameSync(tmp, file);
  } catch (e) {
    return `none (could not write ${file}: ${e.message})`;
  }
  return `${verdict} ${before.sha}`;
}

/** A coverage summary line: istanbul's text-summary (`Statements   : 95.2% ( 100/105 )`) or its
 *  text table's header and `All files` row. Anchored to the line start, so a test name holding
 *  `Lines:` (`ok 981 - failLines: ...`) is not quoted as coverage (#499). */
const COVERAGE_LINE = /^\s*(?:(?:Statements|Branches|Functions|Lines)\s*:\s*(?:[\d.]+|Unknown)%|File\s*\|.*%\s*Lines\s*\||All files\s*\|)/;

/** The coverage lines of a green gate's output, trimmed, at most 8. */
export function coverageLines(out) {
  return out.split(/\r?\n/).filter((l) => COVERAGE_LINE.test(l)).slice(0, 8).map((l) => l.trim());
}

// ---- suite lock (#384) ---------------------------------------------------------------
// One gate run per machine: a mkdir lock whose owner.json records the holder's pid, its
// OS start time, repo and session name. A waiter polls; a holder whose pid is dead, or
// alive with another start time (the pid was reused), is taken over under a short
// `<dir>.takeover` mutex, so two waiters never both break one stale lock. A crash-left
// lock heals itself that way, since its pid dies with the run.

const TAKEOVER_STALE_MS = 30_000; // a taker crashed mid-takeover: its mutex stops blocking
const OWNERLESS_GRACE_MS = 10_000; // a lock dir whose holder died before writing owner.json
const START_READ_TIMEOUT_MS = 10_000; // a hung start-time read counts as unreadable, so the holder stays alive
const RECHECK_START_MS = 30_000; // a waiter re-reads a live holder's start time this often

/** The machine-wide lock dir; CLAUDE_QA_LOCK_DIR gives a test run a private one. */
export function lockDir() {
  return process.env.CLAUDE_QA_LOCK_DIR || join(homedir(), '.claude', 'qa-lock');
}

/** The OS start time of `pid` as an opaque string, or null when it is gone or unreadable. */
export function procStart(pid, spawn = spawnSync, platform = process.platform) {
  if (platform === 'linux') {
    const stat = readIfExists(`/proc/${pid}/stat`);
    return stat ? stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null : null; // field 22, starttime
  }
  const [cmd, argv] =
    platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToFileTimeUtc()`]]
      : ['ps', ['-o', 'lstart=', '-p', String(Number(pid))]];
  // lstart is local time: pin TZ and locale so waiters in other zones read one holder alike (#393)
  const env = platform === 'win32' ? process.env : { ...process.env, TZ: 'UTC', LC_ALL: 'C' };
  const r = spawn(cmd, argv, { encoding: 'utf8', windowsHide: true, timeout: START_READ_TIMEOUT_MS, env }); // a timeout leaves status null
  const out = (r.stdout ?? '').trim();
  return r.status === 0 && out ? out : null;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // exists, owned by someone else
  }
}

/** 'dead' | 'reused' | 'alive' for a lock record. An unreadable start time cannot prove reuse. */
export function holderState(rec, start = procStart) {
  if (!Number.isInteger(rec?.pid) || !pidAlive(rec.pid)) return 'dead';
  if (!rec.start) return 'alive';
  const now = start(rec.pid);
  if (now === null) return pidAlive(rec.pid) ? 'alive' : 'dead';
  return now === rec.start ? 'alive' : 'reused';
}

/** The session's name from the CLI registry (CLAUDE_PID's entry), else '-'. */
function sessionName() {
  const dir = process.env.CLAUDE_SESSIONS_DIR || join(homedir(), '.claude', 'sessions');
  try {
    const name = JSON.parse(readIfExists(join(dir, `${process.env.CLAUDE_PID}.json`)) || 'null')?.name;
    return typeof name === 'string' && name.trim() ? name.trim() : '-';
  } catch {
    return '-';
  }
}

/** The lock's current state: { rec, id, ageMs } with id naming this exact lock dir and owner, or null when free. */
function readLock(dir) {
  let st;
  try {
    st = statSync(dir);
  } catch {
    return null;
  }
  const raw = readIfExists(join(dir, 'owner.json'));
  let rec = null;
  try {
    rec = raw && JSON.parse(raw);
  } catch {
    // half-written: renameSync makes this unreachable short of a foreign writer
  }
  return { rec, id: `${st.ino}:${st.birthtimeMs}:${raw}`, ageMs: Date.now() - st.mtimeMs };
}

const removeDir = (d) => rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

/**
 * Break the stale lock `seen` unless someone changed it first; true when it was broken.
 * `afterStaleStat` is a test seam between a stale mutex's stat and its removal.
 */
export async function takeOver(dir, seen, { afterStaleStat } = {}) {
  const mutex = `${dir}.takeover`;
  try {
    mkdirSync(mutex);
  } catch {
    let st = null;
    try {
      st = statSync(mutex);
    } catch {
      // the other taker just finished
    }
    if (st && Date.now() - st.mtimeMs > TAKEOVER_STALE_MS) {
      afterStaleStat?.();
      // rename is atomic: remove only the mutex we stat'd, and put back a newer one we grabbed by mistake (#393)
      const tomb = `${mutex}.${process.pid}.${Date.now()}`;
      try {
        renameSync(mutex, tomb);
        const moved = statSync(tomb);
        if (moved.ino === st.ino && moved.mtimeMs === st.mtimeMs) await removeDir(tomb);
        else if (existsSync(mutex)) await removeDir(tomb);
        else renameSync(tomb, mutex);
      } catch {
        // gone already: the other taker finished
      }
    }
    return false; // another waiter is taking over; poll again
  }
  try {
    if (readLock(dir)?.id !== seen.id) return false;
    await removeDir(dir);
    return true;
  } finally {
    await removeDir(mutex);
  }
}

/**
 * Wait for and hold the suite lock at `dir`. Logs the holder once per distinct holder it
 * waits on, and each takeover. → { waitedMs, holder (the first one waited on, or null), release() }.
 */
export async function acquireSuiteLock({ dir, repo, session = sessionName(), log: say = log, pollMs = 500, startOf = procStart }) {
  const start = startOf(process.pid); // before t0: waitedMs is the queue time, not this read (#393)
  const t0 = Date.now();
  const mine = JSON.stringify({ pid: process.pid, start, repo, session, since: t0 });
  mkdirSync(join(dir, '..'), { recursive: true });
  let holder = null;
  let announced = null;
  let checked = { id: null, at: 0 };
  for (;;) {
    try {
      mkdirSync(dir);
      const tmp = join(dir, 'owner.json.tmp');
      writeFileSync(tmp, mine);
      renameSync(tmp, join(dir, 'owner.json'));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const seen = readLock(dir);
    if (seen) {
      let state = 'alive';
      if (!seen.rec) state = seen.ageMs > OWNERLESS_GRACE_MS ? 'dead' : 'alive';
      else if (checked.id !== seen.id || Date.now() - checked.at > RECHECK_START_MS) {
        state = holderState(seen.rec);
        checked = { id: seen.id, at: Date.now() };
      } else if (!pidAlive(seen.rec.pid)) state = 'dead';
      if (state !== 'alive') {
        if (await takeOver(dir, seen)) say(`qa-lock: took over from pid ${seen.rec?.pid ?? '?'} (${state === 'dead' ? 'dead' : 'pid reused'}), repo ${seen.rec?.repo ?? '?'}`);
        continue;
      }
      if (seen.rec && announced !== seen.id) {
        announced = seen.id;
        holder ??= seen.rec;
        say(`qa-lock: waiting on pid ${seen.rec.pid}, repo ${seen.rec.repo}, session ${seen.rec.session} (held since ${new Date(seen.rec.since).toISOString()})`);
      }
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  let released = false;
  const ours = () => readIfExists(join(dir, 'owner.json')) === mine;
  return {
    waitedMs: Date.now() - t0,
    holder,
    async release() {
      if (released) return;
      released = true;
      if (ours()) await removeDir(dir);
    },
    releaseSync() {
      if (released) return;
      released = true;
      try {
        if (ours()) rmSync(dir, { recursive: true, force: true });
      } catch {
        // a pinned dir (Node 24 rmSync skips retries): our pid dies with us, so the next waiter takes over
      }
    },
  };
}

/**
 * Release `lock` when the process exits. No signal listeners: they would switch off Node's
 * default stop, and gates under spawnSync would keep running after Ctrl+C. A killed run leaves
 * a dead pid, which the next waiter takes over.
 */
export function releaseOnExit(lock, proc = process) {
  proc.on('exit', () => lock.releaseSync());
}

export function discoverGates(repoPath) {
  const found = [];
  const justfile = readIfExists(join(repoPath, 'justfile')) || readIfExists(join(repoPath, 'Justfile'));
  if (justfile && /^check\s*:/m.test(justfile)) {
    found.push({ name: 'check', cmd: 'just check' });
    if (/^e2e\s*:/m.test(justfile) && !/^check\s*:.*e2e/m.test(justfile)) found.push({ name: 'e2e', cmd: 'just e2e' });
    return found;
  }
  const pkg = readIfExists(join(repoPath, 'package.json'));
  if (pkg) {
    const scripts = JSON.parse(pkg).scripts || {};
    // The lockfile names the runner: pnpm in a Bun repo fails every gate (strate-18).
    const bun = isBunRepo(repoPath);
    for (const name of ['lint', 'typecheck', 'test', 'e2e']) {
      if (scripts[name]) found.push({ name, cmd: bun ? `bun run ${name}` : `pnpm ${name}` });
    }
    return found;
  }
  // Marker files: repos with no justfile/package.json (claude-config's own CI steps).
  const testDir = join(repoPath, 'scripts', 'test');
  if (existsSync(testDir) && readdirSync(testDir).some((f) => f.endsWith('.test.mjs'))) {
    found.push({ name: 'test', cmd: 'node --test "scripts/test/*.test.mjs"' });
  }
  if (existsSync(join(repoPath, 'scripts', 'verify-frontmatter.mjs'))) found.push({ name: 'frontmatter', cmd: 'node scripts/verify-frontmatter.mjs' });
  if (existsSync(join(repoPath, 'scripts', 'harness-map.mjs'))) found.push({ name: 'harness-map', cmd: 'node scripts/harness-map.mjs check' });
  if (existsSync(join(repoPath, 'scripts', 'audit.mjs'))) found.push({ name: 'stamps', cmd: 'node scripts/audit.mjs --stamps' });
  // Godot repos: GUT via justfile only; nothing else to guess safely.
  return found;
}

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const quoteAll = (files) => files.map((f) => `"${f}"`).join(' ');

/** Files changed against merge-base(base, HEAD): committed, uncommitted and untracked, minus deleted ones. Throws when base is unknown. */
export function changedFiles(repo, base) {
  const mb = git(repo, ['merge-base', base, 'HEAD']);
  if (mb.code !== 0) throw new Error(`--changed: cannot find a merge-base with "${base}" (${mb.err || 'unknown ref'}); the word after --changed is the base, so put the repo first: qa.mjs <repo> --changed [base]`);
  // quotepath off: a non-ASCII name comes back as itself, not an octal-escaped quoted string.
  const tracked = git(repo, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', mb.out]);
  const untracked = git(repo, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard']);
  if (tracked.code !== 0 || untracked.code !== 0) throw new Error(`--changed: git failed in ${repo}: ${tracked.err || untracked.err}`);
  const all = [...tracked.out.split('\n'), ...untracked.out.split('\n')].filter(Boolean);
  return [...new Set(all)].filter((f) => existsSync(join(repo, f)));
}

/**
 * The --changed plan for `gates` and the changed `files`: { run: gates with a scoped cmd, skip: SKIP lines
 * for every other gate, note: the one line to print instead when nothing can run, else null }.
 */
export function scopeGates(repo, gates, files) {
  const testGate = gates.find((g) => g.name === 'test');
  const none = (note, code = 0) => ({ run: [], skip: [], note, code });
  if (!testGate) return none(`--changed: no runnable test mapping in ${basename(repo)} (gates: ${gates.map((g) => g.name).join(', ') || 'none'}); run the full gate`);
  let cmd = null;
  const unmapped = [];
  if (testGate.cmd.startsWith('node --test ')) {
    const wantTests = new Set();
    for (const f of files) {
      if (/\.test\.mjs$/.test(f) && f.startsWith('scripts/test/')) wantTests.add(f);
      else if (/\.mjs$/.test(f)) {
        const t = `scripts/test/${basename(f, '.mjs')}.test.mjs`;
        if (existsSync(join(repo, t))) wantTests.add(t);
        else unmapped.push(f);
      }
    }
    if (wantTests.size) cmd = `node --test ${quoteAll([...wantTests].sort())}`;
  } else {
    const pkg = JSON.parse(readIfExists(join(repo, 'package.json')) || '{}');
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const exec = isBunRepo(repo) ? 'bunx' : 'pnpm exec';
    const code = files.filter((f) => CODE_FILE.test(f));
    const flags = { vitest: 'related --run --passWithNoTests', jest: '--findRelatedTests --passWithNoTests' };
    const runner = ['vitest', 'jest'].find((r) => deps[r]);
    if (!runner) return none(`--changed: no runnable test mapping in ${basename(repo)} (no vitest or jest dependency); run the full gate`);
    if (code.length) cmd = `${exec} ${runner} ${flags[runner]} ${quoteAll(code)}`;
  }
  if (!files.length) return none('--changed: no changed files; nothing to run');
  // Code changed and no test runs: red, as a scoped vitest/jest run with no related test is. Docs-only: a note.
  const codeChanged = files.some((f) => CODE_FILE.test(f));
  if (!cmd) return none(`--changed: no test maps to the changed files (${files.length}; tests are matched by name, so a shared helper such as lib.mjs maps to none); not a pass: run the full gate`, codeChanged ? 1 : 0);
  const skip = gates.filter((g) => g !== testGate).map((g) => `SKIP ${g.name} (--changed; full gate runs before PR)`);
  if (unmapped.length) skip.push(`NOTE --changed: no test named after ${unmapped.join(', ')}; only the full gate covers ${unmapped.length === 1 ? 'it' : 'them'}`);
  return { run: [{ name: 'test', cmd }], skip, note: null };
}

/** Console lines for a red gate, capped at 40. The stamps gate's whole output is its finding list (`<file>:<n> names …`), none of which says "fail"; other gates print only failure-looking lines. */
export function failLines(gate, out) {
  const lines = out.split(/\r?\n/);
  const keep = gate.name === 'stamps' ? lines.filter((l) => l.trim()) : lines.filter((l) => /(fail|error|✕|×|✗)/i.test(l));
  return keep.slice(0, 40);
}

/**
 * Verdict for one gate run. A node --test gate that ran no tests (unmatched glob exits 0 with `tests 0`) fails, as in CI.
 * So does a --changed vitest/jest run with no "Tests N passed" line (--passWithNoTests exits 0): zero tests is never green.
 */
export function gateVerdict(gate, code, out) {
  if (code !== 0) return { ok: false };
  // A positive signal, not a "none found" string (vitest 5 says "No affected test files found"): vitest
  // prints ` Tests  3 passed (3)`, jest `Tests:       1 passed, 1 total`.
  if (gate.cmd.includes('--passWithNoTests') && !/^\s*Tests:?\s+.*?\b[1-9]\d*\s+(?:passed|total)\b/m.test(out)) {
    return { ok: false, reason: 'no "Tests N passed" line with N>=1: no test related to the changed files ran; not a pass, run the full gate' };
  }
  if (gate.cmd.startsWith('node --test ')) {
    // Same pattern as ci.yml: spec reporter prints `ℹ tests N`, TAP prints `# tests N`.
    if (!/^(?:ℹ|#) tests [1-9]/m.test(out)) return { ok: false, reason: 'no "tests N" line with N>=1 in output — nothing ran' };
  }
  return { ok: true };
}

async function warnIfPortBusy() {
  for (const port of [3000, 3001]) {
    const busy = await new Promise((res) => {
      const sock = net.connect({ port, host: '127.0.0.1' });
      sock.once('connect', () => { sock.destroy(); res(true); });
      sock.once('error', () => res(false));
      sock.setTimeout(300, () => { sock.destroy(); res(false); });
    });
    if (busy) log(`WARNING: port ${port} has a listener — e2e reuseExistingServer may drive it. Verify the holder before trusting results.`);
  }
}

// Last, so main sees every module-level const initialized.
if (isMain(import.meta.url)) await main();
