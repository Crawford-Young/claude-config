#!/usr/bin/env node
// reviewer-eval.mjs: the #494 reviewer miss-rate eval. The `reviewer` agent reviews 10 merged
// claude-config PRs (reviewer-eval/cases.json), 8 with one seeded defect each and 2 clean controls,
// once per arm (sonnet, opus) per run; reviewer-grade.mjs scores each report.
//
//   node scripts/ab/reviewer-eval.mjs [--dry-run] [--case <id>] [--arm <a>] [--runs <n>] [--cases <file>]
//   node scripts/ab/reviewer-eval.mjs --live [--case <id>] [--arm <a>] [--runs <n>] [--out <dir>] [--source <repo>] [--cases <file>] [--keep] [--timeout-min 30]
//   node scripts/ab/reviewer-eval.mjs --summarize [--out <dir>]
//
// The default is the dry run: per-case and total estimates (rounds x prior x max(diffLines/500,
// floor), and a worst case of rounds x the per-round --max-budget-usd cap), the command and the paths
// a round writes. It calls no model. --live spends real money: run it only once the owner cleared it.
// It prints the same plan before its first round.
//
// A live round builds a fresh repo in a new temp dir: git init, fetch --depth 2 of the case's merge
// commit from --source (default: this checkout), the seed (none for a control) amended into the merge
// commit with its author and committer kept and the `(#N)` PR number dropped from its message, the
// reflog expired, gc, FETCH_HEAD removed, so no ref or object leads to the real merge commit, to later
// history or to this eval. Not hidden: HEAD~1 keeps its real hash and `(#N)`, and a control whose merge
// is unsigned and has no `(#N)` (pr455) rebuilds byte-identical, so HEAD is its real hash (7a7c2e5).
// claude-config is public, so a network lookup of a hash is possible and not detected. agents/reviewer.md goes to .claude/agents/ there, listed in .git/info/exclude.
// claude then runs as that agent on the arm's model at --effort high, with the spec on stdin. Its env
// is an allowlist (HOME, PATH, locale, proxy and CA vars, ANTHROPIC_BASE_URL, plus the names in
// AB_CHILD_ENV_KEEP): session plumbing, tokens and CLAUDE_CTX_* (#500) never reach it. A round is contaminated when its stream holds "reviewer-eval" or "seeds/", or when a
// tool_use input names an absolute or ~ path under this checkout, ~/code/claude-config, a local --source
// or --out (skills/ and workspace/ in a checkout excepted: agents/reviewer.md sends the reviewer there).
// Relative paths after a cd, $HOME, Grep/Glob rooted at a parent dir and network lookups go undetected. Results go to
// <out>/<case>/<arm>-r<n>/ (result.json, report.md, stream.jsonl, stderr.log); on a re-run a graded
// round is skipped and an excluded one runs again. The temp dir is removed unless --keep.

import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { die, isMain, log, parseArgs } from '../lib.mjs';
import { childEnv } from './ab-lib.mjs';
import { gradeControl, gradeSeeded, parseReport, summarize } from './reviewer-grade.mjs';

const AB_DIR = dirname(fileURLToPath(import.meta.url));
/** The checkout this runner runs from: a reviewer that reads it can see the seeds and the real history. */
export const RUNNER_REPO = resolve(AB_DIR, '..', '..');
export const CASES_FILE = join(AB_DIR, 'reviewer-eval', 'cases.json');
export const AGENT_FILE = join(RUNNER_REPO, 'agents', 'reviewer.md');
/** Out of the temp dir, where a reviewer listing /tmp would see it. */
export const DEFAULT_OUT = join(homedir(), '.cache', 'reviewer-eval-results');
/** Strings that only this eval's own files hold: one in a round's stream means the reviewer saw them. */
export const MARKERS = ['reviewer-eval', 'seeds/'];
/** The only env vars the reviewer's claude gets (plus the AB_CHILD_ENV_KEEP names): everything else in a
 *  cloud session is plumbing (session ids, messaging socket and token, ingress token file, AWS_*,
 *  CLOUDSDK_*, GitHub tokens). Closes the env route only; token files at fixed paths stay readable.
 *  Exact-match POSIX names: Linux/cloud only (#504). */
const KEPT_ENV = new Set(['HOME', 'PATH', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'USER', 'SHELL', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'ANTHROPIC_BASE_URL']);
const AGENT = 'reviewer';
const BRANCH = 'review';

const round2 = (x) => Math.round(x * 100) / 100;

/** cases.json plus `dir`, the folder its seeds/ live in. */
export function loadCases(file = CASES_FILE) {
  return { ...JSON.parse(readFileSync(file, 'utf8')), dir: dirname(resolve(file)) };
}

/** The (case, arm) selection for --case / --arm; throws on an unknown one. */
function select(cases, { arm, only } = {}) {
  const arms = Object.keys(cases.eval.arms);
  if (arm !== undefined && !arms.includes(arm)) throw new Error(`arm must be one of ${arms.join(', ')}, got ${JSON.stringify(arm)}`);
  const picked = only ? cases.cases.filter((c) => c.id === only) : cases.cases;
  if (only && !picked.length) throw new Error(`unknown case ${only} (have: ${cases.cases.map((c) => c.id).join(', ')})`);
  return { picked, arms: arm === undefined ? arms : [arm] };
}

/** Per (case, arm) and total: rounds, tokens, turns (tool uses + 1) and $ = rounds x prior x
 *  max(diffLines / prior.diffLines, floor), and the worst case rounds x capUsd. */
export function estimate(cases, { runs, arm, only } = {}) {
  const n = runs === undefined ? cases.eval.runsPerArm : Number(runs);
  if (!(Number.isInteger(n) && n >= 1)) throw new Error(`runs must be a whole number >= 1, got ${JSON.stringify(runs)}`);
  const { picked, arms } = select(cases, { arm, only });
  const { prior } = cases;
  const rows = [];
  for (const c of picked) {
    const factor = Math.max(c.diffLines / prior.diffLines, cases.eval.floor);
    for (const a of arms) {
      const tokens = Math.round(n * prior.tokens * factor);
      const { usdPerMtok, capUsd } = cases.eval.arms[a];
      rows.push({ id: c.id, arm: a, factor, rounds: n, tokens, turns: Math.round(n * (prior.toolUses + 1) * factor), usd: round2((tokens / 1e6) * usdPerMtok), worstUsd: round2(n * capUsd) });
    }
  }
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  return { rows, totals: { rounds: sum('rounds'), tokens: sum('tokens'), turns: sum('turns'), usd: round2(sum('usd')), worstUsd: round2(sum('worstUsd')) } };
}

/** Only the KEPT_ENV vars of `env`, and the comma-separated names in its AB_CHILD_ENV_KEEP, as a new object. */
export function scrubEnv(env) {
  const keep = new Set([...KEPT_ENV, ...(env.AB_CHILD_ENV_KEEP ?? '').split(',').map((k) => k.trim()).filter(Boolean)]);
  return Object.fromEntries(Object.entries(env).filter(([k]) => keep.has(k)));
}

/** The claude CLI: AB_CLAUDE_BIN, then ~/.local/bin/claude when it exists, then `claude` on PATH. */
export function claudeBin({ env = process.env, home = homedir(), exists = existsSync } = {}) {
  if (env.AB_CLAUDE_BIN) return env.AB_CLAUDE_BIN;
  const local = join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  return exists(local) ? local : 'claude';
}

/** claude's argv for one round of an arm ({model, capUsd}). */
export function claudeArgs({ model, capUsd }) {
  return ['-p', '--agent', AGENT, '--model', model, '--effort', 'high', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--permission-mode', 'auto', '--permission-prompts', 'none', '--max-budget-usd', String(capUsd)];
}

/** The review request, the way a director dispatches one: the change under review and its spec. */
export function reviewPrompt(spec) {
  return `Review the change in this checkout: its last commit, \`git diff HEAD~1 HEAD\` (HEAD~1 is the base it was made on). The repo is claude-config, the workspace harness. The spec the change was made for:\n\n${spec}`;
}

/** The MARKERS found in `text`. */
export function contaminationMarkers(text) {
  return MARKERS.filter((m) => text.includes(m));
}

/** A path-like token: absolute (POSIX or a drive letter), ~-rooted or ..-relative, up to a shell or glob character. */
const PATH_TOKEN = /(?<![\w.~\\/-])(?:[A-Za-z]:[\\/]|~(?=[\\/]|$)|\.\.(?=[\\/])|[\\/])[^\s"'`;|&<>(){}[\],*?]*/g;

/** Every string inside a tool input, at any depth. */
function strings(v, acc = []) {
  if (typeof v === 'string') acc.push(v);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, acc);
  return acc;
}

/** A token as an absolute path: ~ against `home`, .. against `cwd`; null for anything else. */
function toPath(token, { home, cwd }) {
  const t = token.replace(/[.:]+$/, '');
  if (t[0] === '~') return join(home, t.slice(1));
  if (t.startsWith('..')) return cwd ? resolve(cwd, t) : null;
  return isAbsolute(t) ? resolve(t) : null;
}

/** True when `p` is `root` or below it. */
function inside(p, root) {
  const r = relative(root, p);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}

/** The paths that tool_use inputs in a stream-json transcript name under one of `roots` and under
 *  none of `allowed`, resolved and in order of first use. Text and tool results are not read. */
export function leakedPaths(stream, { roots, allowed = [], home = homedir(), cwd = null }) {
  const hits = [];
  for (const line of stream.split(/\r?\n/)) {
    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const content = j?.type === 'assistant' && Array.isArray(j.message?.content) ? j.message.content : [];
    for (const item of content) {
      if (item?.type !== 'tool_use') continue;
      for (const s of strings(item.input)) {
        for (const [token] of s.matchAll(PATH_TOKEN)) {
          const p = toPath(token, { home, cwd });
          if (p && roots.some((r) => inside(p, r)) && !allowed.some((a) => inside(p, a)) && !hits.includes(p)) hits.push(p);
        }
      }
    }
  }
  return hits;
}

/** The roots a round must not touch (this checkout, ~/code/claude-config, a local --source, --out),
 *  each as given and as its realpath, and the skills/ and workspace/ dirs of the checkouts, which it may read. */
export function guardRoots({ out, source, home }) {
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  };
  const both = (ps) => [...new Set(ps.flatMap((p) => [resolve(p), real(p)]).filter(Boolean))];
  const repos = [RUNNER_REPO, join(home, 'code', 'claude-config'), ...(existsSync(source) ? [source] : [])];
  return { roots: both([...repos, out]), allowed: both(repos).flatMap((r) => [join(r, 'skills'), join(r, 'workspace')]) };
}

/** The result line of a `claude -p --output-format stream-json` transcript; ok:false when there is none. */
export function parseStream(text) {
  let last = null;
  for (const line of text.split(/\r?\n/)) {
    try {
      const j = JSON.parse(line);
      if (j?.type === 'result') last = j;
    } catch {
      // not a JSON line
    }
  }
  if (!last) return { ok: false, subtype: null, isError: true, result: null, costUsd: null, turns: null, durationMs: null, models: [], usage: {} };
  const usage = last.modelUsage ?? {};
  return { ok: true, subtype: last.subtype ?? null, isError: Boolean(last.is_error), result: last.result ?? null, costUsd: last.total_cost_usd ?? null, turns: last.num_turns ?? null, durationMs: last.duration_ms ?? null, models: Object.keys(usage), usage };
}

const TOKEN_KEYS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'];
const tokensOf = (u) => TOKEN_KEYS.reduce((s, k) => s + (Number(u?.[k]) || 0), 0);

/** The model of a result's modelUsage with the most cost, or, when none has a cost, the most tokens; null when empty. */
export function dominantModel(usage) {
  const entries = Object.entries(usage ?? {});
  if (!entries.length) return null;
  const weight = entries.some(([, u]) => Number(u?.costUSD) > 0) ? (u) => Number(u?.costUSD) || 0 : tokensOf;
  return entries.reduce((best, e) => (weight(e[1]) > weight(best[1]) ? e : best))[0];
}

/** True when the round's dominant model carries the arm's model name: a side model (haiku for a
 *  lookup) alone does not make the round the arm's. */
export function modelMatches(usage, armModel) {
  return Boolean(dominantModel(usage)?.includes(armModel));
}

/** True when a round's result.json parses and the round was graded; an excluded, broken or missing one runs again. */
export function graded(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8')).excluded === null;
  } catch {
    return false;
  }
}

/** Run git in `dir` with no hooks, no signing and no token in its env; throws with git's stderr on failure. → stdout, trimmed. */
function gitIn(dir, args, env = {}) {
  const r = spawnSync('git', ['-C', dir, '-c', `core.hooksPath=${join(dir, '.git', 'no-hooks')}`, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env: childEnv(process.env, env) });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${dir}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** A fresh repo at `dir` holding `merge` re-committed (with `patch` applied, when given; the message
 *  without its `(#N)`; no signature) and its parent only, on branch `review`, with `agentFile`
 *  installed as .claude/agents/reviewer.md. A control is re-committed too, so it looks like a seeded
 *  round; but HEAD~1 keeps its real hash and `(#N)`, and a merge that is unsigned with no `(#N)` (pr455)
 *  rebuilds byte-identical, keeping its real hash. claude-config is public, so a hash can be looked up
 *  over the network, undetected. → {dir, head}. */
export function buildRepo({ source, merge, patch, agentFile, dir }) {
  mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '--quiet']);
  // A file URL, so git's local-clone shortcuts cannot skip --depth.
  const from = existsSync(source) ? pathToFileURL(source).href : source;
  gitIn(dir, ['fetch', '--quiet', '--no-tags', '--depth', '2', from, merge]);
  gitIn(dir, ['checkout', '--quiet', '-b', BRANCH, 'FETCH_HEAD']);
  if (patch) {
    try {
      gitIn(dir, ['apply', '--index', patch]);
    } catch (e) {
      throw new Error(`seed ${patch} does not apply: ${e.message}`);
    }
  }
  const [an, ae, ad, cn, ce, cd] = gitIn(dir, ['log', '-1', '--format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI']).split('\0');
  const message = gitIn(dir, ['log', '-1', '--format=%B']).replace(/[ \t]*\(#\d+\)/g, '');
  gitIn(dir, ['commit', '--quiet', '--amend', '--no-verify', '--cleanup=whitespace', '-m', message], { GIT_AUTHOR_NAME: an, GIT_AUTHOR_EMAIL: ae, GIT_AUTHOR_DATE: ad, GIT_COMMITTER_NAME: cn, GIT_COMMITTER_EMAIL: ce, GIT_COMMITTER_DATE: cd });
  gitIn(dir, ['reflog', 'expire', '--expire=now', '--all']);
  gitIn(dir, ['gc', '--quiet', '--prune=now']);
  rmSync(join(dir, '.git', 'FETCH_HEAD'), { force: true });
  mkdirSync(join(dir, '.claude', 'agents'), { recursive: true });
  copyFileSync(agentFile, join(dir, '.claude', 'agents', `${AGENT}.md`));
  const exclude = join(dir, '.git', 'info', 'exclude');
  const text = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  appendFileSync(exclude, `${text && !text.endsWith('\n') ? '\n' : ''}/.claude/\n`);
  return { dir, head: gitIn(dir, ['rev-parse', 'HEAD']) };
}

const seedPatch = (cases, c) => (c.seed ? join(cases.dir, 'seeds', `${c.id}.patch`) : null);
const roundDir = (out, c, arm, run) => join(out, c.id, `${arm}-r${run}`);

/** Why a round is left out of every rate, in this order; null when it is graded. */
function exclusion({ markers, leaks, s, report, armModel }) {
  if (markers.length || leaks.length) return 'contaminated';
  if (!s.ok || s.isError || /^error/.test(s.subtype ?? '') || !String(s.result ?? '').trim() || report.verdict === null) return 'no-report';
  if (!modelMatches(s.usage, armModel)) return 'model-mismatch';
  return null;
}

/** One live round: build the repo, run claude (`bin`) as the reviewer, grade, write the results. → the result.json object. */
export function runRound(cases, c, arm, run, { out, source, keep, timeoutMs, bin = claudeBin(), env = process.env, home = homedir(), agentFile = AGENT_FILE, say = log }) {
  const results = roundDir(out, c, arm, run);
  const work = mkdtempSync(join(tmpdir(), 'rv-'));
  const dir = join(work, 'claude-config');
  try {
    const { head } = buildRepo({ source, merge: c.merge, patch: seedPatch(cases, c), agentFile, dir });
    const spec = readFileSync(join(cases.dir, 'seeds', `${c.id}.spec.md`), 'utf8');
    const argv = [...(/\.m?js$/.test(bin) ? [process.execPath, bin] : [bin]), ...claudeArgs(cases.eval.arms[arm])];
    say(`running ${c.id} ${arm} r${run} in ${dir}`);
    const started = Date.now();
    const r = spawnSync(argv[0], argv.slice(1), { cwd: dir, env: scrubEnv(env), input: reviewPrompt(spec), encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: timeoutMs });
    const stream = r.stdout ?? '';
    const s = parseStream(stream);
    const markers = contaminationMarkers(`${stream}\n${r.stderr ?? ''}`);
    const leaks = leakedPaths(stream, { ...guardRoots({ out, source, home }), home, cwd: dir });
    const report = parseReport(s.result ?? '');
    const excluded = exclusion({ markers, leaks, s, report, armModel: cases.eval.arms[arm].model });
    const result = {
      case: c.id,
      arm,
      run,
      control: !c.seed,
      head,
      excluded,
      markers,
      leaks,
      grade: c.seed ? gradeSeeded(report, c.seed) : gradeControl(report),
      verdict: report.verdict,
      findings: report.findings.length,
      claude: { exit: r.status, timedOut: r.error?.code === 'ETIMEDOUT', subtype: s.subtype, costUsd: s.costUsd, turns: s.turns, durationMs: s.durationMs, models: s.models, dominantModel: dominantModel(s.usage) },
      wallMs: Date.now() - started,
    };
    mkdirSync(results, { recursive: true });
    writeFileSync(join(results, 'stream.jsonl'), stream);
    writeFileSync(join(results, 'stderr.log'), r.stderr ?? '');
    writeFileSync(join(results, 'report.md'), s.result ?? '');
    writeFileSync(join(results, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    say(`done ${c.id} ${arm} r${run}: ${excluded ?? 'graded'} ${JSON.stringify(result.grade)} $${s.costUsd ?? '?'}, ${s.turns ?? '?'} turns`);
    return result;
  } finally {
    if (keep) say(`kept ${work}`);
    else rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** The per-case, per-arm and total estimate lines, ending in the TOTAL line with the worst case. */
function printPlan(cases, e) {
  log(`prior: ${cases.prior.tokens} tokens, ${cases.prior.toolUses} tool uses per ${cases.prior.diffLines}-line review (${cases.prior.source}); floor ${cases.eval.floor}`);
  for (const r of e.rows) log(`  ${r.id.padEnd(6)} ${r.arm.padEnd(7)} x${r.factor.toFixed(2)}  ${r.rounds} rounds  ~${r.tokens} tokens  ~${r.turns} turns  est. $${r.usd.toFixed(2)}  worst $${r.worstUsd.toFixed(2)}`);
  for (const a of [...new Set(e.rows.map((r) => r.arm))]) {
    const rows = e.rows.filter((r) => r.arm === a);
    const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
    const cfg = cases.eval.arms[a];
    log(`arm ${a} (--model ${cfg.model}, $${cfg.usdPerMtok}/Mtok blended, cap $${cfg.capUsd}/round): ${sum('rounds')} rounds, ~${sum('tokens')} tokens, ~${sum('turns')} turns, est. $${round2(sum('usd')).toFixed(2)}, worst $${round2(sum('worstUsd')).toFixed(2)}`);
  }
  const t = e.totals;
  log(`TOTAL: ${t.rounds} rounds, ~${t.tokens} tokens, ~${t.turns} turns, est. $${t.usd.toFixed(2)}, worst case $${t.worstUsd.toFixed(2)}`);
}

const writesLine = (out) => `writes: ${join(tmpdir(), 'rv-*')} (one per round, removed after it unless --keep) and ${join(out, '<case>', '<arm>-r<n>')} (result.json, report.md, stream.jsonl, stderr.log)`;

function dryRun(cases, opts, { out, source }) {
  const e = estimate(cases, opts);
  log('reviewer-eval dry run: no model calls, nothing written');
  printPlan(cases, e);
  const ids = [...new Set(e.rows.map((r) => r.id))];
  const missing = ids.filter((id) => spawnSync('git', ['-C', source, 'cat-file', '-e', `${cases.cases.find((c) => c.id === id).merge}^{commit}`]).status !== 0);
  if (missing.length) log(`WARNING: ${source} lacks the merge commit of ${missing.join(', ')}; pass --source <a clone that has them>`);
  log(`command: ${claudeBin()} ${claudeArgs({ model: '<arm model>', capUsd: '<arm cap>' }).join(' ')} < prompt (spec on stdin); cwd = the round repo; env reduced to an allowlist (no session plumbing, tokens or CLAUDE_CTX_*)`);
  log(writesLine(out));
  log('a live run needs --live, once the owner has cleared it');
}

function summarizeOut(out) {
  const rounds = [];
  if (existsSync(out)) {
    for (const id of readdirSync(out)) {
      for (const name of readdirSync(join(out, id))) {
        const f = join(out, id, name, 'result.json');
        if (existsSync(f)) rounds.push(JSON.parse(readFileSync(f, 'utf8')));
      }
    }
  }
  log(`${rounds.length} round(s) under ${out}`);
  log(JSON.stringify(summarize(rounds), null, 2));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.live && args['dry-run']) die('--live and --dry-run exclude each other');
  const out = typeof args.out === 'string' ? args.out : DEFAULT_OUT;
  if (args.summarize) return summarizeOut(out);
  const cases = loadCases(typeof args.cases === 'string' ? args.cases : CASES_FILE);
  const source = typeof args.source === 'string' ? args.source : RUNNER_REPO;
  const opts = { runs: args.runs, arm: args.arm, only: args.case };
  let plan;
  try {
    plan = estimate(cases, opts);
  } catch (e) {
    die(e.message);
  }
  if (!args.live) return dryRun(cases, opts, { out, source });
  log(`reviewer-eval LIVE run: ${plan.totals.rounds} rounds on real models, worst case $${plan.totals.worstUsd.toFixed(2)}; graded rounds already under ${out} are skipped`);
  printPlan(cases, plan);
  log(writesLine(out));
  const timeoutMs = Number(args['timeout-min'] ?? 30) * 60_000;
  for (const r of plan.rows) {
    const c = cases.cases.find((x) => x.id === r.id);
    for (let run = 1; run <= r.rounds; run++) {
      if (graded(join(roundDir(out, c, r.arm, run), 'result.json'))) log(`skip ${c.id} ${r.arm} r${run}: already graded`);
      else runRound(cases, c, r.arm, run, { out, source, keep: Boolean(args.keep), timeoutMs });
    }
  }
  summarizeOut(out);
}

if (isMain(import.meta.url)) main();
