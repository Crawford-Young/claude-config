#!/usr/bin/env node
/**
 * cloud-tools.mjs — keeps connector tools that cloud coding sessions never use out of their context,
 * by adding permissions.deny rules to the user settings (~/.claude/settings.json, or
 * $CLOUD_COMPACT_USER_SETTINGS). Idempotent, one output line, exit 0 on every outcome.
 *
 * Why (#508 lever 1): every call re-reads the fixed prefix (system prompt + tool definitions),
 * 58.8k tokens for a director on 2026-12-18. A denied tool is dropped from the tool list of a session
 * that starts afterwards. A live session keeps the definitions it already loaded, so its cache holds.
 *
 * Merges: rules already present (the owner's own included) stay; ours are appended once.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isMain } from './lib.mjs';
import { userSettingsPath } from './cloud-compact.mjs';

const REMOTE = 'mcp__claude-code-remote__';

/**
 * Whole connectors no coding session uses (artifact pages, collaborative docs), plus the remote
 * server's computer/trust tools and environment create/switch. Kept: update_environment (the
 * owner-approved way to unblock a host or env var, used for real unblocks), read_documentation,
 * get_environment, request_credential, add_repo, and every session, trigger and PR tool a director uses.
 */
export const DENY = [
  'mcp__claude-artifacts',
  'mcp__Claude_Docs',
  ...[
    'create_environment',
    'switch_environment',
    'request_computer_folder',
    'list_computer_folders',
    'confirm_repository_trust',
    'watch_url',
    'unwatch_url',
    'resolve_project_session',
    'unarchive_session',
    'set_session_tags',
    'offer_new_repository',
  ].map((t) => REMOTE + t),
];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** `settings` with DENY appended to permissions.deny → { settings, changed }. Pure. */
export function mergeDeny(settings, deny = DENY) {
  if (!isObject(settings)) throw new Error('settings is not a JSON object');
  if (settings.permissions !== undefined && !isObject(settings.permissions)) {
    throw new Error('settings.permissions is not an object');
  }
  const current = settings.permissions?.deny ?? [];
  if (!Array.isArray(current)) throw new Error('settings.permissions.deny is not an array');
  const missing = deny.filter((r) => !current.includes(r));
  const out = structuredClone(settings);
  if (missing.length) out.permissions = { ...(out.permissions ?? {}), deny: [...current, ...missing] };
  return { settings: out, changed: missing.length > 0 };
}

export function pinDeny(file) {
  const current = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const { settings, changed } = mergeDeny(current);
  if (!changed) return 'unchanged';
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(tmp, file);
  return 'written';
}

if (isMain(import.meta.url)) {
  const file = userSettingsPath();
  let result;
  try {
    result = pinDeny(file);
  } catch (err) {
    result = `skipped (${err.message})`;
  }
  console.log(`cloud-tools: ${DENY.length} deny rules: ${result} ${file}`);
}
