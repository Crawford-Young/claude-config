#!/usr/bin/env node
/**
 * cloud-compact.mjs — pins the auto-compact window to 200000 for every Claude model, and the effort
 * level of the models in EFFORT_PINS where none is set. A session runs it itself, at any time (idempotent, one output line):
 *
 *   node ~/code/claude-config/scripts/cloud-compact.mjs [--window=N] [managedSettingsFile]
 *
 * --window raises the window for one session, 200000 to 300000. It isn't remembered: a session with
 * an exception (cloud-company.md) passes it on every run.
 *
 * Owner ruling 2026-12-17: "using the auto compact command is not reliable. sessions are going to
 * have to do that themselves whether through setup script or something else".
 *
 * Primary path: `modelSettings.<id>.autoCompactWindow` in the user settings file
 * (~/.claude/settings.json, or $CLOUD_COMPACT_USER_SETTINGS), for each `claude-*` id in
 * scripts/prices.json. Evidence (live session, 2026-12-17): the owner's `/autocompact 300000` wrote
 * exactly that key, and get_session showed autocompact_state {effective_window 280000, source
 * "settings"}, so a cloud session does read ~/.claude/settings.json and picks a change up live.
 *
 * Second path: env CLAUDE_CODE_AUTO_COMPACT_WINDOW in the managed settings
 * (/etc/claude-code/managed-settings.json). It has never been verified to reach a session, and
 * that file does not exist in the 2026-12-17 container (setup ran 2026-12-03; containers outlive it).
 * The owner's Settings value (2026-12-04) never reached a session either (effective_window 980000,
 * source model-default).
 *
 * Merges, never overwrites: every other key, model and hook stays. Exit 0 on every outcome but a bad
 * argument (1, nothing written): a broken bootstrap must not block a session.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib.mjs';

export const COMPACT_WINDOW = 200000;
const MAX_WINDOW = 300000;
export const PRICES_FILE = join(dirname(fileURLToPath(import.meta.url)), 'prices.json');

export const MANAGED_SETTINGS = '/etc/claude-code/managed-settings.json';

/** Owner rulings: "never past 300k"; 2026-12-17: directors compact under 200k (#489; 150000 compacted at 117k, three times in six minutes, measured 2026-12-17). */
const compactEnv = (window) => ({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window) });
export const COMPACT_ENV = compactEnv(COMPACT_WINDOW);

/** Unset effort is `medium` on these; the baseline is `high` (agents/ROUTING.md, user decision 2026-09-22). */
const EFFORT_PINS = { 'claude-opus-5-6': 'high' };

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** `settings` with the compact env merged into its env → { settings, changed }. Pure. */
export function mergeCompact(settings, window = COMPACT_WINDOW) {
  if (!isObject(settings)) throw new Error('settings is not a JSON object');
  if (settings.env !== undefined && !isObject(settings.env)) throw new Error('settings.env is not an object');
  const out = structuredClone(settings);
  out.env = { ...(out.env ?? {}) };
  let changed = false;
  for (const [k, v] of Object.entries(compactEnv(window))) {
    if (out.env[k] !== v) {
      out.env[k] = v;
      changed = true;
    }
  }
  return { settings: out, changed };
}

/** Claude model ids priced in prices.json: the models a session can run. */
export function claudeModelIds(pricesFile = PRICES_FILE) {
  const { models } = JSON.parse(readFileSync(pricesFile, 'utf8'));
  return Object.keys(models).filter((id) => id.startsWith('claude-'));
}

/** `settings` with modelSettings.<id>.autoCompactWindow set for each id, and EFFORT_PINS filled in
 *  where the entry has no effortLevel → { settings, changed }. Pure. */
export function mergeModelWindow(settings, ids, window = COMPACT_WINDOW) {
  if (!isObject(settings)) throw new Error('settings is not a JSON object');
  if (settings.modelSettings !== undefined && !isObject(settings.modelSettings)) {
    throw new Error('settings.modelSettings is not an object');
  }
  const out = structuredClone(settings);
  out.modelSettings = { ...(out.modelSettings ?? {}) };
  let changed = false;
  for (const id of ids) {
    if (out.modelSettings[id] !== undefined && !isObject(out.modelSettings[id])) {
      throw new Error(`settings.modelSettings.${id} is not an object`);
    }
    const entry = { ...(out.modelSettings[id] ?? {}) };
    const effort = entry.effortLevel === undefined ? EFFORT_PINS[id] : undefined;
    if (entry.autoCompactWindow !== window || effort) {
      entry.autoCompactWindow = window;
      if (effort) entry.effortLevel = effort;
      out.modelSettings[id] = entry;
      changed = true;
    }
  }
  return { settings: out, changed };
}

function writeJson(file, settings) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(tmp, file);
}

function pin(file, merge) {
  const current = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const { settings, changed } = merge(current);
  if (!changed) return 'unchanged';
  writeJson(file, settings);
  return 'written';
}

/** Merge the compact env into the managed `file`, creating it when absent → 'written' | 'unchanged'. */
export function pinCompact(file, window = COMPACT_WINDOW) {
  return pin(file, (s) => mergeCompact(s, window));
}

/** Merge the per-model window and effort pins into the user settings `file` → 'written' | 'unchanged'. */
export function pinUserSettings(file, window = COMPACT_WINDOW, ids = claudeModelIds()) {
  return pin(file, (s) => mergeModelWindow(s, ids, window));
}

export const userSettingsPath = () =>
  process.env.CLOUD_COMPACT_USER_SETTINGS || join(homedir(), '.claude', 'settings.json');

/** CLI args → { window, managed }; throws on an unknown flag or a window out of range. */
function parseArgs(args) {
  const out = { window: COMPACT_WINDOW, managed: MANAGED_SETTINGS };
  for (const arg of args) {
    if (!arg.startsWith('-') && !arg.includes('=')) {
      out.managed = arg;
      continue;
    }
    const window = Number(/^--window=(\d+)$/.exec(arg)?.[1]);
    if (!(window >= COMPACT_WINDOW && window <= MAX_WINDOW)) {
      throw new Error(`${arg}: expected --window=N, ${COMPACT_WINDOW} to ${MAX_WINDOW}`);
    }
    out.window = window;
  }
  return out;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`cloud-compact: nothing written: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  const { window, managed } = args;
  const userFile = userSettingsPath();
  const parts = [];
  for (const [label, file, fn] of [
    ['user', userFile, () => pinUserSettings(userFile, window)],
    ['managed', managed, () => pinCompact(managed, window)],
  ]) {
    try {
      parts.push(`${label} ${fn()} ${file}`);
    } catch (err) {
      parts.push(`${label} skipped ${file} (${err.message})`);
    }
  }
  console.log(`cloud-compact: autoCompactWindow ${window}: ${parts.join('; ')}`);
}

if (isMain(import.meta.url)) main();
