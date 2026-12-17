#!/usr/bin/env node
/**
 * cloud-compact.mjs — pins the auto-compact window in every cloud session, every model.
 *
 *   node scripts/cloud-compact.mjs [managedSettingsFile]
 *
 * Why this file: the owner's Settings value for CLAUDE_CODE_AUTO_COMPACT_WINDOW (2026-12-04, "for
 * all models") never reached a session. Every session checked on 2026-12-04 and 2026-12-05 reported
 * `effective_window` 980000, source `model-default`, while an Opus session's context is 400k, so
 * auto-compact could never fire before the window filled. update_environment refuses the name as a
 * cloud environment variable, and a repo's .claude/settings.json reaches single-repo sessions only.
 * Managed settings (/etc/claude-code/managed-settings.json on Linux) should reach every session
 * whatever its cwd, so setup-cloud.sh writes the window there before Claude starts. Unverified until
 * a fresh session's get_session shows effective_window 150000: server-managed settings, if sent,
 * would replace this file.
 *
 * Merges, never overwrites: every other key and env entry in the file stays. Exit 0 on every
 * outcome: a broken bootstrap must not block a session.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isMain } from './lib.mjs';

export const MANAGED_SETTINGS = '/etc/claude-code/managed-settings.json';

/** Owner rulings: "never past 300k"; 2026-12-17: directors compact around 150k (#489). */
export const COMPACT_ENV = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '150000' };

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** `settings` with COMPACT_ENV merged into its env → { settings, changed }. Pure. */
export function mergeCompact(settings) {
  if (!isObject(settings)) throw new Error('settings is not a JSON object');
  if (settings.env !== undefined && !isObject(settings.env)) throw new Error('settings.env is not an object');
  const out = structuredClone(settings);
  out.env = { ...(out.env ?? {}) };
  let changed = false;
  for (const [k, v] of Object.entries(COMPACT_ENV)) {
    if (out.env[k] !== v) {
      out.env[k] = v;
      changed = true;
    }
  }
  return { settings: out, changed };
}

/** Merge into `file`, creating it and its directory when absent → 'written' | 'unchanged'. */
export function pinCompact(file) {
  const current = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const { settings, changed } = mergeCompact(current);
  if (!changed) return 'unchanged';
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(tmp, file);
  return 'written';
}

if (isMain(import.meta.url)) {
  const file = process.argv[2] ?? MANAGED_SETTINGS;
  try {
    console.log(`cloud-compact: ${pinCompact(file)} ${file}`);
  } catch (err) {
    console.error(`cloud-compact: WARNING: ${file} left alone: ${err.message}`);
  }
}
