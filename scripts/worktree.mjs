#!/usr/bin/env node
// worktree.mjs — create, pre-push lint, remove, and list feature worktrees.
//
//   node worktree.mjs new <repo-path> <slug> [--branch feat/<slug>] [--base <ref>] [--install]
//   node worktree.mjs prepush <worktree-path> [--base main]
//   node worktree.mjs remove <worktree-path> [--port <n>] [--dry-run]
//   node worktree.mjs list [repo]
//
// `new` cuts the branch from origin/<default> (or --base: origin/<ref> when it exists, else a
// local branch or commit), verifies the cut is clean, and
// copies env files per the repo's .worktreeinclude (default: .env, .env.local).
// It prints no launch line: under the company model a worktree is worked by agents
// spawned into it (named by session-name.mjs, #360), not by a pasted unit session.
// `remove` encodes the Windows-safe removal sequence (git remove → force →
// recursive delete → prune) so node_modules lock/long-path failures never need
// hand recovery. It first stops whatever listens on the worktree's serve port (a
// serve-type Justfile recipe's or package.json script's -p/--port/PORT=, or --port):
// stopping the `just serve` wrapper can leave the server holding the directory.
// `prepush` runs commitlint over origin/<base>..HEAD when the checkout has a commitlint
// config and exits non-zero on a failure. Chain it before the push
// (`prepush <wt> && git -C <wt> push ...`) so the push stays a visible, approval-gated
// command rather than one this script runs. Re-running `remove` on a half-removed
// worktree (registration gone, directory left behind) deletes it if empty, or lists
// what remains if not.

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_ENV_FILES,
  defaultBranch,
  die,
  git,
  gitOrDie,
  isRepo,
  log,
  installCommand,
  isMain,
  listenerPidFromNetstat,
  parseArgs,
  parseWorktreeInclude,
  readIfExists,
  resolveRepo,
  workspaceRoot,
  worktreesDir,
} from './lib.mjs';

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];

/** A repo argument: an absolute or ./ ../ path resolves against the cwd; a bare name
 *  (`claude-config`, `web/site`) against the workspace root, then its web/games/apps
 *  folders, so no cwd is required (#423). */
function repoArg(p) {
  if (p && !isAbsolute(p) && !/^\.{1,2}([\\/]|$)/.test(p)) {
    const root = workspaceRoot();
    for (const base of [root, ...['web', 'games', 'apps'].map((d) => join(root, d))]) {
      if (isRepo(join(base, p))) return join(base, p);
    }
    if (!isRepo(resolve(p))) die(`not a git repository: ${p} (looked under ${root}, its web/games/apps folders, and the cwd)`);
  }
  return resolveRepo(p);
}

/** The ref a new branch is cut from. `remoteHasRef` (the fetch of <ref> from origin succeeded):
 *  origin/<ref>. Otherwise only a local branch or commit: a stale
 *  origin/<ref> tracking ref left by a branch deleted on the remote is never used. */
function resolveBase(repo, ref, remoteHasRef) {
  const verify = (cand) => git(repo, ['rev-parse', '--verify', '--quiet', `${cand}^{commit}`]).code === 0;
  if (remoteHasRef) {
    if (verify(`origin/${ref}`)) return `origin/${ref}`;
    die(`--base ${ref}: fetched origin ${ref} but origin/${ref} does not resolve in ${repo}`);
  }
  if (verify(ref)) return ref;
  die(`--base ${ref} resolves to nothing: origin has no branch ${ref} and nothing local by that name exists (no local branch or commit) in ${repo}`);
}

function cmdNew() {
  const repo = repoArg(args._[1]);
  const slug = args._[2];
  if (!slug) die('usage: worktree.mjs new <repo-path> <slug> [--branch <name>] [--base <ref>] [--install]');

  const repoName = basename(repo);
  const branch = args.branch || `feat/${slug}`;
  const base = args.base || defaultBranch(repo);
  const wtPath = join(worktreesDir(), `${repoName}-${slug}`);
  if (existsSync(wtPath)) die(`worktree path already exists: ${wtPath}`);
  mkdirSync(worktreesDir(), { recursive: true });

  // Fetch first: one network call when origin has the branch (the explicit refspec matches
  // the exact branch only, as the old probe did). A failed fetch is then probed with ls-remote:
  // rc 2 (remote reachable, no such branch: a SHA or unpushed branch) resolves locally only,
  // never a stale origin/<base>. Anything else (unreachable remote, auth) dies rather than
  // cutting from a stale ref.
  const fetched = git(repo, ['fetch', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`]);
  const remoteHas = fetched.code === 0;
  if (!remoteHas) {
    const probe = git(repo, ['ls-remote', '--exit-code', 'origin', `refs/heads/${base}`]);
    if (probe.code === 0) die(`git fetch origin ${base} failed in ${repo}: ${fetched.err}`);
    if (probe.code !== 2) die(`git ls-remote origin refs/heads/${base} failed in ${repo}: ${probe.err}`);
  }
  const resolved = resolveBase(repo, base, remoteHas);
  gitOrDie(repo, ['worktree', 'add', wtPath, '-b', branch, resolved]);

  // A branch cut from anything but the base drags foreign commits into the PR range.
  const ahead = gitOrDie(wtPath, ['log', '--oneline', `${resolved}..HEAD`]);
  if (ahead) {
    log(`WARNING: new branch is not clean off ${resolved}:\n${ahead}`);
  }

  // Env files: .worktreeinclude wins; otherwise the default pair.
  const includeText = readIfExists(join(repo, '.worktreeinclude'));
  const wanted = includeText ? parseWorktreeInclude(includeText) : DEFAULT_ENV_FILES;
  const copied = [];
  for (const rel of wanted) {
    const src = join(repo, rel);
    if (existsSync(src)) {
      cpSync(src, join(wtPath, rel), { recursive: true });
      copied.push(rel);
    }
  }

  if (args.install) {
    const [bin, ...installArgs] = installCommand(wtPath);
    const r = spawnSync(bin, installArgs, { cwd: wtPath, stdio: 'inherit', shell: true });
    if (r.status !== 0) log(`WARNING: \`${[bin, ...installArgs].join(' ')}\` failed — run it manually before gates.`);
  }

  const husky = huskyStubs(repo, wtPath);

  log(`worktree: ${wtPath}`);
  log(`branch:   ${branch} (from ${resolved})`);
  log(`env:      ${copied.length ? copied.join(', ') : 'none found to copy'}`);
  if (!includeText && copied.length === 0 && existsSync(join(repo, 'package.json'))) {
    log('note:     no .worktreeinclude and no env files found — verify none are needed.');
  }
  if (husky) log(`husky:    ${husky}`);
  log('note:     dev servers in a worktree need their own port; never reuse another session\'s.');
}

/** True when the checkout uses husky: a `prepare` script running it, or core.hooksPath under .husky/. */
export function isHuskyRepo(dir) {
  try {
    const prepare = JSON.parse(readIfExists(join(dir, 'package.json')) || '{}')?.scripts?.prepare;
    if (typeof prepare === 'string' && /\bhusky\b/.test(prepare)) return true;
  } catch {
    // unparseable package.json: fall through to the git config
  }
  return /^(\.\/)?\.husky(\/|$)/.test(git(dir, ['config', 'core.hooksPath']).out.replace(/\\/g, '/'));
}

// A new worktree has no .husky/_/ (git-ignored, written by `husky` on install), so its
// commit-msg hook silently never runs (#240). The stubs are static sh files, so copy the
// main checkout's rather than need node_modules; with none to copy, say what fixes it.
// The hooks still resolve commitlint from node_modules/.bin, hence the install note.
function huskyStubs(repo, wtPath) {
  if (!isHuskyRepo(repo) || existsSync(join(wtPath, '.husky', '_', 'h'))) return null; // --install already ran husky
  const src = join(repo, '.husky', '_');
  if (existsSync(join(src, 'h'))) {
    cpSync(src, join(wtPath, '.husky', '_'), { recursive: true });
    return `copied .husky/_ stubs from the main checkout (hooks need node_modules: pass --install, or run ${installCommand(wtPath).join(' ')})`;
  }
  log(`WARNING: husky repo, but the main checkout has no .husky/_ stubs to copy — commit-msg (commitlint) will not run in this worktree until you run \`${installCommand(wtPath).join(' ')}\` in it.`);
  return null;
}

/** Parent repo named by a linked worktree's .git pointer file (<repo>/.git/worktrees/<name> → <repo>), or null. */
function pointerRepo(wtPath) {
  const gitFile = readIfExists(join(wtPath, '.git'));
  const m = gitFile && gitFile.match(/gitdir:\s*(.+)/);
  return m ? resolve(m[1].trim(), '..', '..', '..') : null;
}

const COMMITLINT_CONFIGS = [
  ...['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'].map((e) => `commitlint.config.${e}`),
  '.commitlintrc',
  ...['json', 'yaml', 'yml', 'js', 'cjs', 'mjs', 'ts', 'cts', 'mts'].map((e) => `.commitlintrc.${e}`),
];

/** The commitlint config file in `dir` ('package.json' for its `commitlint` key), or null. */
export function commitlintConfig(dir) {
  const file = COMMITLINT_CONFIGS.find((n) => existsSync(join(dir, n)));
  if (file) return file;
  try {
    if (JSON.parse(readIfExists(join(dir, 'package.json')) || '{}')?.commitlint) return 'package.json';
  } catch {
    // unparseable package.json: no config there
  }
  return null;
}

/** Entry script of @commitlint/cli under `dir`'s node_modules, or null. Run with node, so no .cmd shim or shell. */
function commitlintCli(dir) {
  const pkgDir = join(dir, 'node_modules', '@commitlint', 'cli');
  try {
    const { bin } = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    const entry = typeof bin === 'string' ? bin : bin?.commitlint;
    return entry ? join(pkgDir, entry) : null;
  } catch {
    return null;
  }
}

// CI was the first place a bad subject failed (dog-eat-dog#23: a reword, a force-push and
// an extra CI round), because the worktree's commit-msg hook never ran. This is the local
// gate: lint every commit the push would send.
function cmdPrepush() {
  if (!args._[1]) die('usage: worktree.mjs prepush <worktree-path> [--base main]');
  const wtPath = resolve(args._[1]);
  const repo = pointerRepo(wtPath) || (existsSync(join(wtPath, '.git')) ? wtPath : null);
  if (!repo) die(`${wtPath} is not a git checkout`);

  const config = commitlintConfig(wtPath);
  if (!config) return log(`commitlint: no config in ${wtPath} — skipped`);

  const base = args.base || defaultBranch(repo);
  const from = `origin/${base}`;
  gitOrDie(wtPath, ['fetch', 'origin', base]);
  const count = Number(gitOrDie(wtPath, ['rev-list', '--count', `${from}..HEAD`]));
  if (count === 0) return log(`commitlint: no commits over ${from}..HEAD`);

  // The worktree's own install wins; one without node_modules borrows the main checkout's
  // (its config then comes from the main checkout too: commitlint reads it from its cwd).
  const home = [wtPath, repo].find((d) => commitlintCli(d));
  if (!home) die(`commitlint config ${config} found but @commitlint/cli is not installed in ${wtPath} or ${repo} — run ${installCommand(wtPath).join(' ')}, then re-run prepush`);
  const head = gitOrDie(wtPath, ['rev-parse', 'HEAD']);
  const r = spawnSync(process.execPath, [commitlintCli(home), '--from', from, '--to', head], { cwd: home, encoding: 'utf8' });
  if (r.error) die(`commitlint could not run: ${r.error.message}`);
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  if (r.status !== 0) die(`commitlint failed over ${from}..HEAD — reword the failing commits before pushing:\n${out}`);
  if (out) log(out);
  log(`commitlint: ${count} commit${count === 1 ? '' : 's'} clean over ${from}..HEAD (${config})`);
}

const SERVE_NAME = /serve|dev|start|preview/i;
const PORT_RE = /(?:^|\s)(?:-p|--port)(?:\s+|=)(\d{2,5})(?!\d)|\bPORT=(\d{2,5})(?!\d)/g;

/** Ports in `text`'s -p/--port/PORT= settings. */
function portsIn(text) {
  return [...text.matchAll(PORT_RE)].map((m) => Number(m[1] || m[2])).filter((p) => p > 0 && p < 65536);
}

/**
 * Serve ports a checkout declares: the -p/--port/PORT= values in its serve-type
 * (serve/dev/start/preview) Justfile recipes and package.json scripts. Other recipes are
 * ignored, so an `ssh -p 22` elsewhere is never read as a server.
 */
export function servePorts(dir) {
  const bodies = [];
  const just = readIfExists(join(dir, 'Justfile')) ?? readIfExists(join(dir, 'justfile')) ?? '';
  let recipe = null;
  for (const line of just.split(/\r?\n/)) {
    if (/^\s/.test(line)) {
      if (recipe && SERVE_NAME.test(recipe)) bodies.push(line);
      continue;
    }
    // a recipe header, `name args: deps`; `name := value` is a variable, not a recipe
    const m = /^@?([A-Za-z_][\w-]*)[^:#]*:(?!=)/.exec(line);
    recipe = m ? m[1] : line.trim() === '' ? recipe : null;
  }
  try {
    const { scripts } = JSON.parse(readIfExists(join(dir, 'package.json')) || '{}') || {};
    for (const [name, body] of Object.entries(scripts || {})) {
      if (SERVE_NAME.test(name) && typeof body === 'string') bodies.push(body);
    }
  } catch {
    // unparseable package.json: no scripts to read
  }
  return [...new Set(bodies.flatMap(portsIn))].sort((a, b) => a - b);
}

/** PIDs listening on a TCP port (netstat on Windows, lsof elsewhere; [] if neither answers). */
function listenerPids(port) {
  if (process.platform === 'win32') {
    const pid = listenerPidFromNetstat(spawnSync('netstat', ['-ano'], { encoding: 'utf8' }).stdout, port);
    return pid ? [pid] : [];
  }
  const r = spawnSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
  return [...new Set((r.stdout || '').split(/\s+/).filter((p) => /^\d+$/.test(p)))];
}

/** Image name of a PID for the log line, or 'process'. */
function processName(pid) {
  const r = process.platform === 'win32'
    ? spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' })
    : spawnSync('ps', ['-p', pid, '-o', 'comm='], { encoding: 'utf8' });
  const out = (r.stdout || '').trim();
  return (process.platform === 'win32' ? /^"([^"]+)"/.exec(out)?.[1] : out) || 'process';
}

/** Kill a PID and its children. → true on success. */
function stopPid(pid) {
  const r = process.platform === 'win32'
    ? spawnSync('taskkill', ['/F', '/T', '/PID', pid], { encoding: 'utf8' })
    : spawnSync('kill', ['-9', pid], { encoding: 'utf8' });
  return r.status === 0;
}

/** Ports from --port (comma-separated), dying on a value that isn't one. */
function flagPorts() {
  if (args.port === undefined) return [];
  const ports = String(args.port).split(',').map(Number);
  if (args.port === true || ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) die('--port needs a port number (or a comma-separated list)');
  return ports;
}

// Stopping the `just serve` wrapper left `node …serve… -p 8060` alive and holding the
// worktree, so `git worktree remove` failed with "Permission denied" (dog-eat-dog#17).
// Stop the listener itself, whatever started it.
function stopServePorts(wtPath, dryRun) {
  const ports = [...new Set([...servePorts(wtPath), ...flagPorts()])];
  for (const port of ports) {
    for (const pid of listenerPids(port)) {
      const what = `${processName(pid)} (PID ${pid}) listening on port ${port}`;
      if (dryRun) log(`would stop ${what}`);
      else if (stopPid(pid)) log(`stopped ${what}`);
      else log(`WARNING: could not stop ${what}`);
    }
  }
}

async function cmdRemove() {
  if (!args._[1]) die('usage: worktree.mjs remove <worktree-path> [--port <n>] [--dry-run]');
  const wtPath = resolve(args._[1]);
  if (!existsSync(wtPath)) die(`worktree path not found: ${wtPath}`);
  const dryRun = Boolean(args['dry-run']);

  const repo = pointerRepo(wtPath);
  if (!repo) {
    // No pointer: either a half-removed worktree (git dropped the registration but the
    // directory delete failed) or a mistyped path. Only an empty directory is safe to finish.
    let left;
    try {
      if (!statSync(wtPath).isDirectory()) die(`${wtPath} is not a directory`);
      left = readdirSync(wtPath);
    } catch (e) {
      die(`could not inspect ${wtPath}: ${e.message}`);
    }
    if (left.length === 0) {
      if (dryRun) return log(`would remove ${wtPath} (half-removed worktree: no .git pointer, empty directory)`);
      try {
        rmdirSync(wtPath); // only ever removes an empty directory
      } catch (e) {
        die(holderMessage(wtPath, e));
      }
      log(`removed ${wtPath} (half-removed worktree: no .git pointer, empty directory)`);
      return;
    }
    const shown = left.slice(0, 10).map((n) => `  ${n}`).join('\n');
    const more = left.length > 10 ? `\n  ...and ${left.length - 10} more` : '';
    die(`${wtPath} does not look like a linked worktree (.git pointer missing) and is not empty; remove it by hand if intended. Contents:\n${shown}${more}`);
  }
  stopServePorts(wtPath, dryRun);
  if (dryRun) return log(`would remove ${wtPath} (registered in ${repo})`);

  // Captured before the directory goes: realpath resolves 8.3 short names and junctions to the long path git prints.
  let listedAs = wtPath;
  try {
    listedAs = realpathSync.native(wtPath);
  } catch {
    // keep the resolved path
  }
  // A locked entry (native `claude -w` locks its worktrees) survives remove and prune (#352).
  const reason = lockReason(gitOrDie(repo, ['worktree', 'list', '--porcelain']), listedAs);
  if (reason !== null) {
    log(`${wtPath} is locked${reason ? ` (${reason})` : ''}; unlocking`);
    git(repo, ['worktree', 'unlock', wtPath]);
  }
  let r = git(repo, ['worktree', 'remove', wtPath]);
  if (r.code !== 0) r = git(repo, ['worktree', 'remove', '--force', wtPath]);
  if (r.code !== 0 || existsSync(wtPath)) {
    // Windows: node_modules file locks and >260-char paths defeat git's removal.
    // fs.rm with retries handles both (node uses \\?\ long paths internally).
    // Async rm, not rmSync: on Node 24 rmSync ignores maxRetries for a folder another
    // process holds as its cwd, so only the async form waits out a holder that is exiting (#197).
    try {
      await rm(wtPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (e) {
      die(holderMessage(wtPath, e));
    }
  }
  gitOrDie(repo, ['worktree', 'prune']);
  if (listsPath(gitOrDie(repo, ['worktree', 'list', '--porcelain']), listedAs)) die(`git still lists ${wtPath} after prune in ${repo} (check \`git worktree list --porcelain\` for a lock or other cause)`);
  log(`removed ${wtPath} (pruned in ${repo})`);
}

const normPath = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** Porcelain entries as `{ path, lines }`, tolerant of CRLF. */
function porcelainEntries(porcelain) {
  return porcelain
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/).filter(Boolean))
    .filter((lines) => lines[0]?.startsWith('worktree '))
    .map((lines) => ({ path: lines[0].slice(9), lines }));
}

/** True when `git worktree list --porcelain` output has an entry for `path` (separator and case blind, whole-path match). */
export function listsPath(porcelain, path) {
  const want = normPath(path);
  return porcelainEntries(porcelain).some((e) => normPath(e.path) === want);
}

/** The lock reason for `path`'s entry ('' for a bare lock), or null when unlocked or not listed. */
export function lockReason(porcelain, path) {
  const want = normPath(path);
  const entry = porcelainEntries(porcelain).find((e) => normPath(e.path) === want);
  const line = entry?.lines.find((l) => l === 'locked' || l.startsWith('locked '));
  return line === undefined ? null : line.slice(7);
}

/** Delete-failure message. The script can't see a session's tracked cwd, so it names the likely holder. */
function holderMessage(wtPath, e) {
  return `could not delete ${wtPath}: ${e.message}\nLikely holder: a Claude session or shell whose working directory is inside this worktree. Move it out first (a separate \`cd ~/code\` call), then re-run.`;
}

function cmdList() {
  const targets = [];
  if (args._[1]) {
    targets.push(repoArg(args._[1]));
  } else {
    const root = workspaceRoot();
    for (const domain of ['web', 'games', 'apps']) {
      const dir = join(root, domain);
      if (!existsSync(dir)) continue;
      for (const name of readdirSafe(dir)) {
        const p = join(dir, name);
        if (existsSync(join(p, '.git'))) targets.push(p);
      }
    }
    for (const name of ['claude-config', 'docs']) {
      const p = join(root, name);
      if (existsSync(join(p, '.git'))) targets.push(p);
    }
  }
  for (const repo of targets) {
    const r = git(repo, ['worktree', 'list']);
    const lines = r.out.split('\n').filter(Boolean);
    if (lines.length > 1 || args._[1]) {
      log(`# ${repo}`);
      for (const l of lines) log(`  ${l}`);
    }
  }
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

if (isMain(import.meta.url)) {
  if (cmd === 'new') cmdNew();
  else if (cmd === 'prepush') cmdPrepush();
  else if (cmd === 'remove') await cmdRemove();
  else if (cmd === 'list') cmdList();
  else die('usage: worktree.mjs new <repo-path> <slug> [--branch <name>] [--base <ref>] [--install] | prepush <path> | remove <path> | list [repo]');
}
