// round.mjs: builds one #271 round on disk and runs claude in it; run.mjs and canary.mjs share it.
//
// A round lives under <tmp>/ab/<round id>, which is the session's HOME:
//   code/.worktrees/claude-config-<N>  the ticket checkout: the parent and its history only, no branch, no remote
//   code/claude-config          all but bare: the harness checkout at the ticket's harness commit
//   code/{CLAUDE.md,<domain>/}  all but bare: that commit's workspace/ (the ancestor CLAUDE.md chain)
//   .claude/                    CLAUDE_CONFIG_DIR: settings for the arm, the account (no login: auth is the
//                               user's CLAUDE_CODE_OAUTH_TOKEN), an empty projects/ (no memory, and
//                               transcripts no other round can see); all but bare add skills/, agents/, rules/,
//                               and unit overlays agents/unit.md and agents/tester.md from the live harness,
//                               pair agents/unit.md alone with arms/pair-unit.patch applied (#494)
//   AppData/{Roaming,Local}     APPDATA and LOCALAPPDATA, so Windows code finds the round as its home too
//   tmp/                        TEMP, TMP and TMPDIR, so the session's temp files stay in the round;
//                               Git Bash's /tmp follows it or not (probeTmpMapping)
//   .config/gh, .gitconfig      gh with no login; git with no credential helper and no transport

import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { log } from '../lib.mjs';
import { PAIR_PATCH_FILE, RUN_COMMAND, applyPatch, ancestorClaudeMds, barrierEnv, checkoutSteps, childEnv, gitconfigEntries, promptFrom, pruneClaudeJson, samePath, tokenHelp, transformSettings, usesHarness } from './ab-lib.mjs';

/** Run an argv; throw with its output on failure. → stdout */
export function must(argv, opts = {}) {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error(`${argv.join(' ')} failed (rc ${r.status ?? r.error?.code}):\n${r.stderr || r.stdout}`);
  return r.stdout;
}

/** A fresh repo at `dest` holding `sha` and its history only: no branch, no remote, no tags, and none
 *  of the `absent` commits (a clone would bring main, and main holds the fix). */
export function fetchCheckout(source, sha, dest, absent = []) {
  const env = childEnv(process.env);
  for (const c of checkoutSteps(source, sha, dest)) must(c, { env });
  const head = must(['git', '-C', dest, 'rev-parse', 'HEAD'], { env }).trim();
  if (head !== sha) throw new Error(`${dest} is at ${head}, not ${sha}`);
  const refs = must(['git', '-C', dest, 'for-each-ref'], { env }).trim();
  if (refs) throw new Error(`${dest} has refs beyond HEAD:\n${refs}`);
  for (const s of absent) {
    if (spawnSync('git', ['-C', dest, 'cat-file', '-e', `${s}^{commit}`], { env }).status === 0) throw new Error(`${dest} holds ${s}: the fix would be readable`);
  }
}

/** Write a git config file of [key, value] entries. */
function writeGitconfig(file, entries) {
  writeFileSync(file, '');
  for (const [k, v] of entries) must(['git', 'config', '--file', file, '--add', k, v]);
}

const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});

/** The user's own Claude config dir and global .claude.json, the sources a round's config is built from. */
export function realClaudePaths(env = process.env) {
  const config = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return { config, globalJson: env.CLAUDE_CONFIG_DIR ? join(config, '.claude.json') : join(homedir(), '.claude.json') };
}

/** Build the round in plan.layout (which must not exist yet) and return the env for the gates
 *  (claude's adds the user's CLAUDE_CODE_OAUTH_TOKEN, which it alone gets), the prompt, and the
 *  overlaid definitions as [{file, blob}] (null in arms that overlay nothing). */
export function prepareRound(plan, { workspace }) {
  const { layout: l, ticket, arm } = plan;
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) throw new Error(tokenHelp(RUN_COMMAND));
  // Before anything is built, so a missing definition leaves no round dir behind.
  for (const o of plan.overlay) if (!existsSync(o.from)) throw new Error(`the ${arm} arm overlays ${o.from}, which does not exist`);
  // #494: a patched overlay (pair) is built here too, so a patch that no longer applies fails loudly first.
  const patched = new Map();
  for (const o of plan.overlay.filter((x) => x.patch)) {
    try {
      patched.set(o, applyPatch(readFileSync(o.from, 'utf8'), readFileSync(o.patch, 'utf8')));
    } catch (e) {
      throw new Error(`the ${arm} arm's patch ${o.patch} no longer applies to ${o.from}: ${e.message}. Rebase the patch on today's file before a ${arm} round`);
    }
  }
  const real = realClaudePaths();
  for (const d of [l.root, l.appData, l.localAppData, l.tmp]) mkdirSync(d, { recursive: true });
  fetchCheckout(plan.source, ticket.parent, l.checkout, [ticket.merge]);
  if (usesHarness(arm)) {
    fetchCheckout(plan.harnessSource, ticket.harness, l.harness, [ticket.merge]);
    cpSync(join(l.harness, 'workspace'), l.code, { recursive: true });
    for (const d of readdirSync(join(l.harness, 'skills'), { withFileTypes: true })) {
      if (d.isDirectory() && existsSync(join(l.harness, 'skills', d.name, 'SKILL.md'))) cpSync(join(l.harness, 'skills', d.name), join(l.config, 'skills', d.name), { recursive: true });
    }
    cpSync(join(l.harness, 'agents'), join(l.config, 'agents'), { recursive: true });
    for (const o of plan.overlay) {
      if (patched.has(o)) writeFileSync(o.to, patched.get(o));
      else cpSync(o.from, o.to);
    }
    // Harness commits before #345 have no rules/.
    if (existsSync(join(l.harness, 'rules'))) cpSync(join(l.harness, 'rules'), join(l.config, 'rules'), { recursive: true });
  }
  mkdirSync(join(l.config, 'projects'), { recursive: true });
  const settings = transformSettings(readJson(join(real.config, 'settings.json')), { arm, liveHarness: plan.harnessSource, harnessDir: l.harness, denyRoots: [workspace, real.config], exists: existsSync });
  writeFileSync(join(l.config, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  writeFileSync(join(l.config, '.claude.json'), JSON.stringify(pruneClaudeJson(readJson(real.globalJson))));
  mkdirSync(l.gh, { recursive: true });
  const list = ['--system', '--global'].map((scope) => spawnSync('git', ['config', scope, '--list', '-z'], { encoding: 'utf8' }).stdout ?? '').join('');
  writeGitconfig(l.gitconfig, gitconfigEntries(list));

  const above = ancestorClaudeMds(l.checkout);
  if (arm === 'bare' && above.length) throw new Error(`a CLAUDE.md above the bare checkout would load: ${above.join(', ')}`);
  if (usesHarness(arm) && !above.includes(join(l.code, 'CLAUDE.md'))) throw new Error(`the ${arm} checkout has no harness CLAUDE.md above it (found: ${above.join(', ') || 'none'})`);

  // The git blob of the bytes copied (the round's own file, unfiltered) ties the run to the commit that holds them.
  // A patched one also records the file it came from and the patch, each by its blob (#494).
  const blob = (f) => must(['git', 'hash-object', '--no-filters', '--', f]).trim();
  const overlay = plan.overlay.length ? plan.overlay.map((o) => ({ file: o.file, blob: blob(o.to), ...(o.patch && { source: blob(o.from), patch: PAIR_PATCH_FILE, patchBlob: blob(o.patch) }) })) : null;
  return { env: childEnv(process.env, barrierEnv(l)), prompt: promptFrom(ticket.body), overlay };
}

/** Where Git Bash mounts /tmp in a session run under `env`: the bash.exe beside git (the one claude
 *  finds), spawned straight from node as claude spawns it, answers `cygpath -w /tmp`. msys follows the
 *  TEMP it is given, except under a Git Bash that already mounted /tmp at the real temp (#290). → {mapsTo:
 *  'round' | 'real' | 'other', path, error}, mapsTo and path null with the reason in `error` when there
 *  is no answer (no Git Bash: any POSIX host). */
export function probeTmpMapping(env, { roundTmp, realTemp, spawn = spawnSync }) {
  const ask = (cmd, args) => {
    const r = spawn(cmd, args, { env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
    const out = r.status === 0 ? r.stdout.trim() : '';
    return { out, error: out ? null : `${cmd} ${args.join(' ')} gave no answer (${r.error?.code ?? `rc ${r.status}`})` };
  };
  const git = ask('git', ['--exec-path']);
  // <Git>/mingw64/libexec/git-core -> <Git>/bin/bash.exe
  const { out: path, error } = git.error ? git : ask(join(git.out, '..', '..', '..', 'bin', 'bash.exe'), ['-c', '/usr/bin/cygpath -w /tmp']);
  if (error) return { mapsTo: null, path: null, error };
  // Resolved, because either side can carry an 8.3 short name.
  const full = (p) => {
    try {
      return realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const is = (p) => samePath(full(path), full(p));
  return { mapsTo: is(roundTmp) ? 'round' : is(realTemp) ? 'real' : 'other', path, error: null };
}

/** The mapping the scan goes by, from the probes `before` the session and `after` the gates. Every Git Bash
 *  of the user may share one mount table, so one opened mid-round could move /tmp: it is the round's only
 *  when both probes say so, else the answer that differs. `probes` keeps both answers. */
export const heldTmpMapping = (before, after) => ({ ...(before.mapsTo === 'round' ? after : before), probes: [before.mapsTo, after.mapsTo] });

/** The round dir after the round: kept (`keep`) with a PowerShell line to remove it, else removed. */
export async function releaseRound(root, keep) {
  if (!existsSync(root)) return;
  if (keep) {
    log(`kept the round dir (--keep); remove it when done: Remove-Item -Recurse -Force "${root}"`);
    return;
  }
  try {
    // Async rm: Node 24's rmSync ignores maxRetries, and a just-exited child can still pin a file.
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    log(`removed the round dir ${root}`);
  } catch (e) {
    log(`WARNING: could not remove the round dir (${e.code ?? e.message}); remove it when done: Remove-Item -Recurse -Force "${root}"`);
  }
}

/** git args for a literal search of a commit in a checkout the session could write: its replace refs and
 *  grep.* config are left out (lineNumber and column are the valid keys that change a -F -h result; an
 *  invalid value fails git, which explains nothing, so the scan flags). */
const GREP = ['--no-replace-objects', '-c', 'grep.lineNumber=false', '-c', 'grep.column=false', 'grep', '-F'];

/** A predicate: does any of `trees` ([{repo, sha}]) hold the literal string anywhere (a substring of
 *  some line), at that commit? The scan asks it only of what the round served, never of what the
 *  session wrote: a tool result showing a round file that spells a real path reaches nothing, but a
 *  command that spells it is the reach. Cached. git runs under `env`, which holds no token: the
 *  session could write the checkout's git config, and git runs commands from it (#286). */
export function treeExplains(trees, env = childEnv(process.env)) {
  const seen = new Map();
  return (s) => {
    if (!seen.has(s)) seen.set(s, trees.some(({ repo, sha }) => spawnSync('git', ['-C', repo, ...GREP, '-q', '-e', s, sha, '--'], { env }).status === 0));
    return seen.get(s);
  };
}

/** A predicate: is `line` verbatim a whole line of a file in any of `trees` ([{repo, sha}]) at that
 *  commit, LF or CRLF? git grep has no whole-line switch, so it lists the lines holding `line` (-F; -h
 *  prints a revision's lines bare) and one must equal it. The scan asks this of what an Edit, Write or
 *  MultiEdit wrote, a line at a time: keeping a line the checkout already holds reaches nothing. A
 *  substring never answers yes: the tree spells the live repo path inside longer lines (round 5,
 *  Major A). A line git can't take as an argument (a NUL, or too long to spawn) answers no. Cached. `env` as in treeExplains. */
export function treeHasLine(trees, env = childEnv(process.env)) {
  const seen = new Map();
  const holds = ({ repo, sha }, line) => {
    const r = spawnSync('git', ['-C', repo, ...GREP, '-h', '--no-color', '-e', line, sha, '--'], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 && r.stdout.split('\n').some((l) => l === line || l === `${line}\r`);
  };
  return (line) => {
    if (!seen.has(line)) seen.set(line, !line.includes('\0') && trees.some((t) => holds(t, line)));
    return seen.get(line);
  };
}

/** Kill a process and its children: the session's Bash tools outlive claude otherwise. */
function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/** Run claude (`cmd` + args) with `input` on stdin; past `timeoutMs` the whole process tree is killed. */
export function runClaude(cmd, args, { cwd, env, input, timeoutMs }) {
  return new Promise((resolve) => {
    const c = spawn(cmd[0], [...cmd.slice(1), ...args], { cwd, env, detached: process.platform !== 'win32' });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(c);
    }, timeoutMs);
    const done = (status, extra = '') => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr: `${stderr}${extra}`, timedOut });
    };
    c.on('close', (status) => done(status));
    c.on('error', (e) => done(-1, `\nspawn: ${e.message}`));
    c.stdin.end(input);
  });
}

/** What a redacted token reads as. */
export const TOKEN_PLACEHOLDER = '<CLAUDE_CODE_OAUTH_TOKEN>';

/** `text` with `secret` replaced by TOKEN_PLACEHOLDER; → [text, whether it held the secret]. */
export const redactText = (text, secret) => (secret && text.includes(secret) ? [text.split(secret).join(TOKEN_PLACEHOLDER), true] : [text, false]);

/** Replace `secret` with TOKEN_PLACEHOLDER in every file under `dir` (bytes kept as they are
 *  elsewhere); → how many files held it. A session that echoes its env puts its token in its output.
 *  A file or folder it can't read or write doesn't stop the walk: the rest are redacted, then it throws
 *  naming each one, which may still hold the secret, and each whose own name does (the secret redacted
 *  there too); the error's `redacted` is the count. */
export function redactSecret(dir, secret) {
  if (!secret || !existsSync(dir)) return 0;
  let redacted = 0;
  const failed = [];
  const visit = (f) => {
    if (basename(f).includes(secret)) failed.push(`${f} (in its name)`);
    try {
      const s = statSync(f);
      if (s.isDirectory()) {
        if (lstatSync(f).isSymbolicLink()) failed.push(`${f} (a link to a folder, not followed)`);
        else for (const name of readdirSync(f)) visit(join(f, name));
      }
      if (!s.isFile()) return;
      const [text, hit] = redactText(readFileSync(f).toString('latin1'), secret);
      if (!hit) return;
      writeFileSync(f, Buffer.from(text, 'latin1'));
      redacted++;
    } catch (e) {
      failed.push(`${f} (${e.code ?? e.message})`);
    }
  };
  visit(dir);
  if (failed.length) throw Object.assign(new Error(redactText(`could not redact the token from ${failed.length} file(s) or folder(s) under ${dir}, which may still hold it: ${failed.join(', ')}`, secret)[0]), { redacted });
  return redacted;
}

/** Copy a round's projects dir `from` to `to`, entry by entry: node's recursive cpSync aborts the process
 *  at a folder it can't open. Only files and folders are copied: a link could point out of the round, or
 *  hide a transcript. → `jsonl` (every saved transcript line, as a re-scan reads them), `failed` (each entry
 *  it couldn't save, with why) and `unscanned` (what the contamination scan may have missed, relative to
 *  `from`: a folder or transcript among `failed`, any link, and `from` itself, by its name, when that is
 *  missing or no transcript came out of it). */
export function saveTranscripts(from, to) {
  const failed = [];
  const unscanned = [];
  const visit = (rel) => {
    const f = join(from, rel);
    let scanned = true;
    try {
      const s = lstatSync(f);
      if (s.isDirectory()) {
        mkdirSync(join(to, rel), { recursive: true });
        for (const name of readdirSync(f)) visit(join(rel, name));
        return;
      }
      if (!s.isFile()) throw new Error(`a ${s.isSymbolicLink() ? 'link' : 'special file'}, not followed`);
      scanned = rel.endsWith('.jsonl');
      cpSync(f, join(to, rel));
    } catch (e) {
      failed.push(`${f} (${e.code ?? e.message})`);
      if (scanned) unscanned.push(rel || basename(from));
    }
  };
  visit('');
  const jsonl = transcriptText(to);
  if (!jsonl && !unscanned.length) unscanned.push(basename(from));
  return { jsonl, failed, unscanned };
}

/** Every transcript line under a results dir's transcripts, for the scan and a re-scan. */
export function transcriptText(dir) {
  if (!existsSync(dir)) return '';
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
    .map((e) => readFileSync(join(e.parentPath, e.name), 'utf8'))
    .join('\n');
}
