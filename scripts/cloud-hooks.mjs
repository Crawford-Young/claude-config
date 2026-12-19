#!/usr/bin/env node
/**
 * cloud-hooks.mjs — wires context-gauge, subagent-budget and cloud-stop-guard into a cloud checkout (#473).
 *
 *   node scripts/cloud-hooks.mjs <repoDir> <hooksDir>
 *   node scripts/cloud-hooks.mjs --stage [<repoDir> [<hooksDir>]]
 *
 * Why this file: hooks bind per checkout; a single-repo session reads the repo's own
 * .claude/settings.json (code.claude.com/docs/en/settings.md, settings in cloud sessions,
 * verified: 2026-12). setup-cloud.sh calls this for each checkout before Claude starts, so the
 * hooks bind there. Multi-repo sessions and project threads read no hooks at all, so they have
 * no context cap (docs/MIGRATION-cloud.md section 6).
 *
 * Merges, never overwrites: every existing key and hook stays, a hook already wired (same
 * command, quoted or not, any matcher) is not added again, and only the CLOUD_ENV keys are
 * set. An untracked file it writes is listed in .git/info/exclude, once. A tracked file (#475:
 * metroduel tracks its enabledPlugins) is merged in the working copy and marked skip-worktree,
 * so its own keys still apply, `git status` stays clean and no commit or push carries the hooks;
 * nothing is written to the repo's history. Leaves the file alone, with a warning, when the
 * directory is not a git work tree, when a tracked file differs from HEAD (skip-worktree would hide
 * the edit), when the checkout is sparse (git clears skip-worktree there) or when the file is not
 * valid settings JSON. Once wired, an edit the session makes to a tracked file is hidden too:
 * `--stage` stages it without the hooks and CLOUD_ENV keys, and the working copy stays wired (#476);
 * it finds the hooks by file name in any directory, so hooksDir is optional there and repoDir defaults
 * to the cwd's work tree. It refuses (exit 1, index untouched) when any wiring is left after stripping.
 * Exit 0 on every outcome but a usage error: a broken bootstrap must not block a session.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isMain } from './lib.mjs';

/** [event, hook] pairs; no matcher, so every tool call and every turn is seen. */
export const WIRING = [
  ['UserPromptSubmit', 'context-gauge'],
  ['PostToolUse', 'context-gauge'],
  ['PreToolUse', 'subagent-budget'],
  ['Stop', 'cloud-stop-guard'],
];

export const SETTINGS_REL = '.claude/settings.json';

/**
 * Cloud context-gauge bands, set through the settings `env` key (the 2026-12-03 probe showed it
 * reaches the hook). Owner ruling 2026-12-04: compact, don't hand off, so the bands only inform
 * (125k/135k: under the 144k compaction threshold of a 200000 window, 80% of the 180000
 * effective window on Claude Code 2.1.352, and above the ~92k a director sits at right after a
 * compaction, measured 2026-12-17) and BLOCK sits far above any window and never fires.
 * Subagent-budget lines stay at their defaults. CLAUDE_CTX_CLOUD switches context-gauge's texts
 * to "auto-compact will run" and also enables cloud-stop-guard, which does nothing without it.
 */
export const CLOUD_ENV = {
  CLAUDE_CTX_NUDGE: '125000',
  CLAUDE_CTX_WARN: '135000',
  CLAUDE_CTX_BLOCK: '100000000',
  CLAUDE_CTX_CLOUD: '1',
};

/** The command-string form the 2026-12-03 cloud probe ran (a5a6a8e), the path quoted for the shell. */
export const hookCommand = (hooksDir, hook) => `node "${hooksDir}/${hook}.mjs"`;

/** The unquoted form an earlier run wrote: still counts as wired. */
const legacyCommand = (hooksDir, hook) => `node ${hooksDir}/${hook}.mjs`;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * `settings` with the WIRING and CLOUD_ENV merged in → { settings, changed }. Pure: the input is not
 * mutated. Throws on a shape it cannot merge into, so the caller leaves the file alone.
 */
export function mergeHooks(settings, hooksDir) {
  if (!isObject(settings)) throw new Error('settings is not a JSON object');
  if (settings.hooks !== undefined && !isObject(settings.hooks)) throw new Error('settings.hooks is not an object');
  if (settings.env !== undefined && !isObject(settings.env)) throw new Error('settings.env is not an object');
  const out = structuredClone(settings);
  out.hooks ??= {};
  out.env ??= {};
  let changed = false;
  for (const [key, value] of Object.entries(CLOUD_ENV)) {
    if (out.env[key] === value) continue;
    out.env[key] = value;
    changed = true;
  }
  for (const [event, hook] of WIRING) {
    const groups = out.hooks[event] ?? [];
    if (!Array.isArray(groups) || !groups.every((g) => isObject(g) && Array.isArray(g.hooks))) {
      throw new Error(`settings.hooks.${event} is not a list of hook groups`);
    }
    const command = hookCommand(hooksDir, hook);
    const wired = [command, legacyCommand(hooksDir, hook)];
    if (groups.some((g) => g.hooks.some((h) => wired.includes(h?.command)))) continue;
    out.hooks[event] = [...groups, { hooks: [{ type: 'command', command }] }];
    changed = true;
  }
  return { settings: out, changed };
}

/** A command of either wired form (quoted or unquoted) for one of the WIRING hooks, in any directory. */
const isWiredCommand = (command) =>
  typeof command === 'string' && WIRING.some(([, hook]) => new RegExp(`^node "?.*/${hook}\\.mjs"?$`).test(command));

/** What of the cloud wiring is still in `settings` → a list of strings; empty when it is clean. */
export function wiringLeft(settings) {
  const left = [];
  for (const [key, value] of Object.entries(CLOUD_ENV)) if (settings.env?.[key] === value) left.push(`env ${key}`);
  for (const groups of isObject(settings.hooks) ? Object.values(settings.hooks) : []) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of isObject(g) && Array.isArray(g.hooks) ? g.hooks : []) {
        const hook = WIRING.find(([, name]) => typeof h?.command === 'string' && h.command.includes(`${name}.mjs`));
        if (hook) left.push(`${hook[1]}.mjs in ${JSON.stringify(h.command)}`);
      }
    }
  }
  return left;
}

/**
 * `settings` with what mergeHooks added taken out again → a new object: the wired hook entries
 * (quoted or not, whatever directory, as the same hooks can be reached through a symlinked one), CLOUD_ENV keys still at the cloud value, and any hook group, event, `hooks` or
 * `env` left empty that `base` (the committed file) did not have. Everything else is the session's.
 */
export function stripHooks(settings, base = {}) {
  const out = structuredClone(settings);
  if (isObject(out.env)) {
    for (const [key, value] of Object.entries(CLOUD_ENV)) if (out.env[key] === value) delete out.env[key];
    if (Object.keys(out.env).length === 0 && !isObject(base.env)) delete out.env;
  }
  if (isObject(out.hooks)) {
    for (const [event, groups] of Object.entries(out.hooks)) {
      if (!Array.isArray(groups)) continue;
      const kept = groups
        .map((g) => (isObject(g) && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isWiredCommand(h?.command)) } : g))
        .filter((g, i) => !(isObject(g) && Array.isArray(g.hooks) && g.hooks.length === 0 && groups[i].hooks.length > 0));
      if (kept.length === 0 && !Array.isArray(base.hooks?.[event])) delete out.hooks[event];
      else out.hooks[event] = kept;
    }
    if (Object.keys(out.hooks).length === 0 && !isObject(base.hooks)) delete out.hooks;
  }
  return out;
}

/** `text` of an exclude file with `line` appended → the new text, or null when it is already there. */
export function addExcludeLine(text, line) {
  if (text.split(/\r?\n/).includes(line)) return null;
  return `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`;
}

const git = (repoDir, ...args) => spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' });

/** Wire one checkout → a one-line outcome; `warn` is true when it left the file alone. */
export function wireRepo(repoDir, hooksDir) {
  const file = join(repoDir, SETTINGS_REL);
  if (git(repoDir, 'rev-parse', '--is-inside-work-tree').stdout?.trim() !== 'true') {
    return { warn: true, message: `${repoDir} is not a git work tree; left alone` };
  }
  // Exit 1 alone means untracked: 0 is tracked, anything else is a git failure.
  const status = git(repoDir, 'ls-files', '--error-unmatch', SETTINGS_REL).status;
  if (status !== 0 && status !== 1) return { warn: true, message: `${file}: git ls-files failed (${status}); left alone` };
  const tracked = status === 0;
  let exclude = null;
  let hidden = false;
  if (tracked) {
    // Sparse checkout clears skip-worktree on any file present on disk, which would un-hide the hooks.
    if (git(repoDir, 'config', '--bool', 'core.sparseCheckout').stdout?.trim() === 'true') {
      return { warn: true, message: `${file} is tracked in a sparse checkout; left alone (this session has no context cap)` };
    }
    // 'S' is skip-worktree, from an earlier run. Otherwise any difference from HEAD, staged or not
    // (a deleted file included), is the session's own edit, which skip-worktree would hide.
    hidden = git(repoDir, 'ls-files', '-v', '--', SETTINGS_REL).stdout?.startsWith('S ') === true;
    if (hidden ? !existsSync(file) : git(repoDir, 'diff', '--quiet', 'HEAD', '--', SETTINGS_REL).status !== 0) {
      return { warn: true, message: `${file} is tracked and has local changes; left alone (this session has no context cap)` };
    }
  } else {
    // Resolved before any write: a file that can't be excluded would show up as untracked.
    const exPath = git(repoDir, 'rev-parse', '--git-path', 'info/exclude');
    const rel = exPath.status === 0 ? exPath.stdout.trim() : '';
    if (!rel) return { warn: true, message: `${file}: no info/exclude path; left alone` };
    exclude = isAbsolute(rel) ? rel : join(repoDir, rel);
  }
  let current = {};
  let merged;
  try {
    if (existsSync(file)) current = JSON.parse(readFileSync(file, 'utf8'));
    merged = mergeHooks(current, hooksDir);
  } catch (e) {
    return { warn: true, message: `${file}: ${e.message}; left alone` };
  }
  // Hidden before the write, so a failed write leaves an unchanged file, never a dirty tree.
  if (tracked && merged.changed && git(repoDir, 'update-index', '--skip-worktree', '--', SETTINGS_REL).status !== 0) {
    return { warn: true, message: `${file}: git update-index --skip-worktree failed; left alone` };
  }
  if (merged.changed) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(merged.settings, null, 2)}\n`);
  }
  if (exclude) {
    const next = addExcludeLine(existsSync(exclude) ? readFileSync(exclude, 'utf8') : '', SETTINGS_REL);
    if (next !== null) {
      mkdirSync(dirname(exclude), { recursive: true });
      writeFileSync(exclude, next);
    }
  }
  return { warn: false, message: `${file}: ${merged.changed ? 'hooks wired' : 'already wired'}${tracked && (hidden || merged.changed) ? ' (tracked; skip-worktree)' : ''}` };
}

/**
 * Stage a hidden tracked settings.json without the hooks → { ok, message }. Writes the stripped
 * file to the index only (hash-object + update-index --cacheinfo), so the working copy keeps the
 * hooks (found by file name, so hooksDir is not needed), and re-marks skip-worktree so they stay out of `git status`.
 */
export function stageRepo(repoDir) {
  const file = join(repoDir, SETTINGS_REL);
  const hidden = git(repoDir, 'ls-files', '-v', '--', SETTINGS_REL).stdout?.startsWith('S ') === true;
  if (!hidden || !existsSync(file)) return { ok: false, message: `${file} is not a tracked, hidden settings.json; stage it with git add` };
  let stripped;
  try {
    const head = git(repoDir, 'show', `HEAD:${SETTINGS_REL}`);
    const base = head.status === 0 ? JSON.parse(head.stdout) : {};
    stripped = stripHooks(JSON.parse(readFileSync(file, 'utf8')), isObject(base) ? base : {});
  } catch (e) {
    return { ok: false, message: `${file}: ${e.message}; nothing staged` };
  }
  const left = wiringLeft(stripped);
  if (left.length > 0) return { ok: false, message: `${file}: the cloud wiring is still there after stripping (${left.join('; ')}); nothing staged` };
  const mode = git(repoDir, 'ls-files', '-s', '--', SETTINGS_REL).stdout?.split(/\s/)[0];
  if (!/^1\d{5}$/.test(mode ?? '')) return { ok: false, message: `${file}: could not read its index mode; nothing staged` };
  const blob = spawnSync('git', ['-C', repoDir, 'hash-object', '-w', '--stdin'], { encoding: 'utf8', input: `${JSON.stringify(stripped, null, 2)}\n` });
  const sha = blob.status === 0 ? blob.stdout.trim() : '';
  if (!sha || git(repoDir, 'update-index', '--cacheinfo', `${mode},${sha},${SETTINGS_REL}`).status !== 0) {
    return { ok: false, message: `${file}: git could not stage it; nothing staged` };
  }
  if (git(repoDir, 'update-index', '--skip-worktree', '--', SETTINGS_REL).status !== 0) {
    return { ok: false, message: `${file}: staged, but skip-worktree could not be re-set; the hooks now show in git status` };
  }
  return { ok: true, message: `${file}: staged without the cloud hooks; the working copy keeps them` };
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  const stage = args[0] === '--stage';
  // --stage finds the hooks by file name, so its hooksDir is optional (and ignored); its repoDir
  // defaults to the work tree of the cwd, which makes the short form work from inside the repo.
  let [repoDir, hooksDir] = stage ? args.slice(1) : args;
  if (stage) repoDir ??= git(process.cwd(), 'rev-parse', '--show-toplevel').stdout?.trim();
  if (!repoDir || (!stage && !hooksDir)) {
    console.error('usage: node scripts/cloud-hooks.mjs <repoDir> <hooksDir> | --stage [<repoDir> [<hooksDir>]]');
    process.exit(2);
  }
  if (stage) {
    const { ok, message } = stageRepo(repoDir);
    (ok ? console.log : console.error)(`cloud-hooks: ${message}`);
    process.exit(ok ? 0 : 1);
  }
  try {
    const { warn, message } = wireRepo(repoDir, hooksDir);
    (warn ? console.error : console.log)(`cloud-hooks: ${warn ? 'WARNING: ' : ''}${message}`);
  } catch (e) {
    console.error(`cloud-hooks: WARNING: ${repoDir}: ${e.message}`);
  }
}
