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
 * It also adds one permissions.allow rule (ALLOW, below) so a session can merge a pull request, and
 * deny rules for commands that only look like that merge (MERGE_DENY).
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

const MERGE = 'gh api -X PUT repos/Crawford-Young/';

/**
 * Owner ruling 2026-12-22 ("let cloud sessions merge freely"): auto mode's check had refused green,
 * reviewed merges. The rule matches the command as text, so only this spelling counts
 * (cloud-company.md, "Merge it yourself"). With it, the review and CI steps there are what stands
 * between a bad change and `main`.
 */
export const ALLOW = [`Bash(${MERGE}*/pulls/*/merge -f merge_method=* -f sha=*)`];

/**
 * A `*` also matches spaces and slashes, so ALLOW alone would pass another endpoint or method that
 * carries the merge text in a field. Deny beats allow: these refuse a space or an extra path part
 * before `/merge`, an encoded path (`%2F`), query, fragment, `..`, a gh placeholder (`{branch}`,
 * `:branch`), a glob or brace anywhere (the shell expands it after the match), `-X` or a long flag,
 * and any field or flag after `merge_method`. An extra field before it matches no rule, so it goes to
 * auto mode's check. Text matching, not a boundary.
 */
export const MERGE_DENY = [
  `Bash(${MERGE}* */pulls/*/merge *)`,
  `Bash(${MERGE}*/*/pulls/*/merge *)`,
  `Bash(${MERGE}*/pulls/* */merge *)`,
  `Bash(${MERGE}*/pulls/*/*/merge *)`,
  `Bash(${MERGE}*%*/merge *)`,
  `Bash(${MERGE}*?*)`,
  `Bash(${MERGE}*\\**)`,
  `Bash(${MERGE}*[*)`,
  `Bash(${MERGE}*#*/merge *)`,
  `Bash(${MERGE}*{*)`,
  `Bash(${MERGE}*:*/merge *)`,
  `Bash(${MERGE}*..*/merge *)`,
  `Bash(${MERGE}*/pulls/*/merge *-*X*)`,
  `Bash(${MERGE}*/pulls/*/merge *--*)`,
  `Bash(${MERGE}*/merge -f merge_method=* -* -f sha=*)`,
  `Bash(${MERGE}*/merge -f merge_method=* -f sha=* -*)`,
];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const RULES = { deny: [...DENY, ...MERGE_DENY], allow: ALLOW };

/** `settings` with the deny and allow rules appended to permissions → { settings, changed }. Pure. */
export function mergeRules(settings, rules = RULES) {
  if (!isObject(settings)) throw new Error('settings is not a JSON object');
  if (settings.permissions !== undefined && !isObject(settings.permissions)) {
    throw new Error('settings.permissions is not an object');
  }
  const out = structuredClone(settings);
  let changed = false;
  for (const [kind, ours] of Object.entries(rules)) {
    const current = settings.permissions?.[kind] ?? [];
    if (!Array.isArray(current)) throw new Error(`settings.permissions.${kind} is not an array`);
    const missing = ours.filter((r) => !current.includes(r));
    if (!missing.length) continue;
    out.permissions = { ...(out.permissions ?? {}), [kind]: [...current, ...missing] };
    changed = true;
  }
  return { settings: out, changed };
}

export function pinRules(file) {
  const current = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const { settings, changed } = mergeRules(current);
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
    result = pinRules(file);
  } catch (err) {
    result = `skipped (${err.message})`;
  }
  console.log(`cloud-tools: ${RULES.deny.length} deny, ${RULES.allow.length} allow: ${result} ${file}`);
}
