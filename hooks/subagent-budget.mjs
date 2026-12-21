#!/usr/bin/env node
// subagent-budget.mjs — PreToolUse hook (no matcher), the hand-back budget stop inside
// subagents (#381). A director cannot see a running agent's size; runs went to 431k
// before anyone looked. The subagent's own context is read the way budget-replay.mjs
// reads a run's peak: input + cache read + cache write of its latest request.
//
//   150k  soft  once per agent, a note into its context (PreToolUse additionalContext):
//               finish the current step, write the commit-message file if the task keeps
//               one, hand back.
//   200k  hard  every tool call outside ALLOWED_AT_HARD is blocked (exit 2), saying so;
//               Read too from hard + READ_MARGIN, so Read can't grow an agent unbounded.
// Env overrides: CLAUDE_CTX_AGENT_SOFT / CLAUDE_CTX_AGENT_HARD.
//
// Subagent = the payload carries `agent_id` (hooks docs, common input fields: PreToolUse
// and PostToolUse inside a subagent carry agent_id + agent_type). Main sessions have none
// and are context-gauge's. Only SubagentStop names the subagent's transcript
// (agent_transcript_path, `<session>/subagents/agent-<agent_id>.jsonl`), so a tool event
// derives that path from transcript_path + session_id + agent_id (agent-name-guard reads
// meta.json the same way). No file there: nothing to measure, the call passes.
//
// Fails OPEN: a budget, not a safety boundary. A crashed check must not wedge an agent
// that is trying to hand back.
//
// Static imports are node builtins only (#399): a main session's call leaves at the entry
// check below before _hooklib and context-gauge load, which is most of the hook's cost over
// a bare node start. The node spawn itself stays (hooks/README.md, Subagent budget).

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Default lines in tokens (user's choice, 2026-11-13, from the #381 replay). */
export const LINES = { soft: 150_000, hard: 200_000 };

/** What an agent needs at the hard line to write its commit-message file and hand back:
 *  Read (Edit and an overwriting Write need the file read first), the file tools, the
 *  hand-back, and ToolSearch in case the hand-back tool is deferred. An agent with no
 *  hand-back tool ends with its final message, which needs no tool call. */
export const ALLOWED_AT_HARD = ['Read', 'Write', 'Edit', 'MultiEdit', 'SubagentHandback', 'ToolSearch'];
/** Read runs past the hard line only up to hard + this (#399); Write needs no Read for a new file. */
export const READ_MARGIN = 20_000;
/** A soft note the transcript never records (another hook blocked its call) is given again, up to this many in all. */
export const MAX_SOFT_NOTES = 3;

const TAG = '[subagent-budget]';
const PLAIN_ID = /^[\w-]+$/;

const positive = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** The soft and hard lines, env-overridable. */
export function lines(env = process.env) {
  return {
    soft: positive(env.CLAUDE_CTX_AGENT_SOFT) ?? LINES.soft,
    hard: positive(env.CLAUDE_CTX_AGENT_HARD) ?? LINES.hard,
  };
}

/** The agent id without its `agent-` prefix (payloads carry either); null when not a plain id. */
const agentKey = (id) => {
  const s = id == null ? '' : String(id);
  return PLAIN_ID.test(s) ? s.replace(/^agent-/, '') : null;
};

/** The subagent's own transcript, from a main or a subagent transcript_path; null when unknowable or absent. */
export function agentTranscript({ transcript_path: tp, session_id: sid, agent_id: id } = {}) {
  const key = agentKey(id);
  if (typeof tp !== 'string' || !tp || !PLAIN_ID.test(String(sid ?? '')) || !key) return null;
  const dir = dirname(tp);
  const sessionDir = basename(dir) === 'subagents' ? dirname(dir) : join(dir, String(sid));
  const p = join(sessionDir, 'subagents', `agent-${key}.jsonl`);
  return existsSync(p) ? p : null;
}

/** From a transcript tail: the latest request's id, and whether a soft note is recorded as reaching the agent. */
function transcriptFacts(text) {
  let req = null;
  let noted = false;
  for (const l of (text || '').split('\n')) {
    if (!l || l[0] !== '{') continue; // tail read can slice a line in half
    let o;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (o.type === 'assistant' && o.message?.usage) req = o.requestId || o.message.id || o.uuid || req;
    else if (o.type === 'attachment' && o.attachment?.type === 'hook_additional_context' && JSON.stringify(o.attachment.content ?? '').includes(TAG)) noted = true;
  }
  return { req, noted };
}

const tk = (n) => `${Math.floor(n / 1000)}k`; // floored: 199,999 is not "200k"
const k = (n) => `${n / 1000}k`;
const list = (names) => `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const NOT_READ = ALLOWED_AT_HARD.filter((t) => t !== 'Read');
const FILE_STEP = 'If your task keeps a commit-message file, write it (What / Verified / Next / Ruled out, with what is left under Next:)';
const HAND_BACK = 'Then hand back with what is left: through SubagentHandback, or as your final message if you have no hand-back tool.';

function softText(tokens, l) {
  return [
    `${TAG} Your context is ~${tk(tokens)} tokens (soft line ${k(l.soft)}).`,
    `Finish the current step. ${FILE_STEP}. Then hand back with what is left.`,
    `At ${k(l.hard)} every tool but ${list(ALLOWED_AT_HARD)} is blocked, and Read too from ${k(l.hard + READ_MARGIN)}.`,
  ].join(' ');
}

function hardText(tokens, l, tool) {
  return [
    `${TAG} Your context is ~${tk(tokens)} tokens, over the ${k(l.hard)} hard line: ${tool} is blocked.`,
    `Only ${list(NOT_READ)} still run, and Read until ${k(l.hard + READ_MARGIN)}.`,
    `${FILE_STEP} now. ${HAND_BACK}`,
  ].join(' ');
}

function ceilingText(tokens, l) {
  return [
    `${TAG} Your context is ~${tk(tokens)} tokens, past the ${k(l.hard + READ_MARGIN)} read ceiling (hard line ${k(l.hard)}): Read is blocked too.`,
    `Only ${list(NOT_READ)} still run.`,
    `If your task keeps a commit-message file, write it now with Write, or Edit if you already read it (What / Verified / Next / Ruled out, with what is left under Next:). ${HAND_BACK}`,
  ].join(' ');
}

/** Whether this call gives the soft note, decided under withClaim. Once per agent, except that
 *  a note the transcript never records after a later request was dropped (another hook blocked
 *  its call; hooks run in parallel, so none can know at the time) and is given again, up to
 *  MAX_SOFT_NOTES. A note the transcript records is never given again. */
function claimSoft(hl, sid, key, tokens, facts) {
  const stateDir = join(hl.claudeDir, 'subagent-budget');
  const file = join(stateDir, `${sid}__${key}.json`);
  const claimed = hl.withClaim(file, () => {
    const s = hl.readState(file);
    if (s.delivered) return false;
    if (facts.noted) {
      if (s.soft) hl.writeState(file, { ...s, delivered: true });
      return false;
    }
    if (s.soft && ((s.notes ?? 1) >= MAX_SOFT_NOTES || facts.req == null || facts.req === s.req)) return false;
    hl.writeState(file, { soft: true, tokens, req: facts.req, notes: (s.notes ?? 0) + 1 });
    try {
      hl.pruneOlderThan(stateDir, hl.WEEK_MS, Date.now());
    } catch {
      // best-effort, like context-gauge's sweep
    }
    return true;
  });
  return claimed === true;
}

export async function main(payload) {
  if (payload?.agent_id == null || payload.agent_id === '') return; // main session: context-gauge's
  const path = agentTranscript(payload);
  if (!path) return;
  const [hl, gauge] = await Promise.all([import('./_hooklib.mjs'), import('./context-gauge.mjs')]);
  const tail = gauge.readTail(path);
  const tokens = gauge.contextTokens(tail, { sidechain: true });
  const l = lines();
  if (tokens == null || tokens < l.soft) return;
  const tool = payload.tool_name || 'this tool';
  if (tokens >= l.hard) {
    if (tool === 'Read' && tokens >= l.hard + READ_MARGIN) hl.block(ceilingText(tokens, l));
    if (!ALLOWED_AT_HARD.includes(tool)) hl.block(hardText(tokens, l, tool));
    return;
  }
  if (!claimSoft(hl, payload.session_id, agentKey(payload.agent_id), tokens, transcriptFacts(tail))) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: softText(tokens, l) } }));
}

// Entry. An imported module must not read stdin (the test suite imports this one), so this
// is scripts/lib.mjs's isMain, inlined: loading lib.mjs costs a main session ~4 ms.
const isEntry = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isEntry()) {
  try {
    const raw = readFileSync(0, 'utf8').replace(/^\uFEFF/, '');
    // A main session's payload has no agent_id key: leave before any harness module loads.
    if (/"agent_id"\s*:/.test(raw)) await main(JSON.parse(raw));
  } catch (err) {
    const { logError } = await import('./_hooklib.mjs');
    logError('subagent-budget', err);
  }
}
