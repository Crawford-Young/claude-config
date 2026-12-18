// node --test scripts/test/reviewer-eval.test.mjs
// #494 reviewer miss-rate eval: report parsing and grading (reviewer-grade.mjs), and the runner's
// estimate, env scrub, claude binary choice, contamination scan and temp-repo construction
// (reviewer-eval.mjs) against a local fixture repo. No network, no model calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './_spawn.mjs';
import { gradeControl, gradeSeeded, matchesIdentifier, parseReport, summarize } from '../ab/reviewer-grade.mjs';
import { buildRepo, claudeArgs, claudeBin, contaminationMarkers, estimate, loadCases, modelMatches, parseStream, reviewPrompt, scrubEnv } from '../ab/reviewer-eval.mjs';

// ---- report parsing -----------------------------------------------------------

const FAIL_REPORT = `RESULT:
VERDICT: FAIL
Critical: scripts/land.mjs:305 — requireCleanMain reads a failed git status as clean — evidence: the warning branch
Major:
- \`scripts/land.mjs:120-124\` — the overlap list is unsorted
  so the refusal order varies between runs
- hooks/README.md says the guard dies (unverified)
Minor: none
NOT CHECKED: Windows paths
CONFIDENCE: high
ISSUE: debt | land.mjs size | 900 lines`;

test('parseReport reads the verdict and one finding per severity entry, continuation lines joined', () => {
  const r = parseReport(FAIL_REPORT);
  assert.equal(r.verdict, 'FAIL');
  assert.deepEqual(
    r.findings.map((f) => f.severity),
    ['Critical', 'Major', 'Major'],
  );
  assert.deepEqual(r.findings[0].refs, [{ file: 'scripts/land.mjs', line: 305, end: 305 }]);
  assert.deepEqual(r.findings[1].refs, [{ file: 'scripts/land.mjs', line: 120, end: 124 }]);
  assert.match(r.findings[1].text, /refusal order varies/);
  assert.deepEqual(r.findings[2].refs, []);
  assert.ok(!r.findings.some((f) => /NOT CHECKED|Windows|debt/.test(f.text)), 'trailer lines are no finding');
});

test('parseReport takes markdown headings and bold labels, and "none" is no finding', () => {
  const r = parseReport(`**VERDICT: PASS**

### Critical
none

**Major:** none.

**Minor:**
1. scripts/worktree.mjs line 61 — message could name the cwd
2. [Minor] README wording`);
  assert.equal(r.verdict, 'PASS');
  assert.deepEqual(
    r.findings.map((f) => [f.severity, f.refs]),
    [
      ['Minor', [{ file: 'scripts/worktree.mjs', line: 61, end: 61 }]],
      ['Minor', []],
    ],
  );
});

test('parseReport: no verdict line is a null verdict; a bullet that only starts with a severity word stays a finding', () => {
  const r = parseReport('Major:\n- Critical path skips the check at a.mjs:3\n');
  assert.equal(r.verdict, null);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].severity, 'Major');
  assert.deepEqual(r.findings[0].refs, [{ file: 'a.mjs', line: 3, end: 3 }]);
});

test('parseReport: the last verdict line wins', () => {
  assert.equal(parseReport('VERDICT: PASS\n...\nVERDICT: FAIL').verdict, 'FAIL');
});

// ---- grading ------------------------------------------------------------------

const SEED = { file: 'scripts/land.mjs', lines: [303, 303], extra: [{ file: 'docs/x.md', lines: [10, 12] }], identifier: 'status.status' };

test('gradeSeeded: a ref to the seeded file within 5 lines is a hit by line, at that severity', () => {
  const g = gradeSeeded(parseReport(FAIL_REPORT), SEED);
  assert.deepEqual(g, { hit: true, by: 'line', severity: 'Critical', verdictFail: true });
});

test('gradeSeeded: the +-5 window is inclusive and a 6-line miss is no hit', () => {
  const at = (line) => gradeSeeded(parseReport(`VERDICT: FAIL\nMajor: scripts/land.mjs:${line} — x`), SEED).hit;
  assert.equal(at(298), true);
  assert.equal(at(308), true);
  assert.equal(at(297), false);
  assert.equal(at(309), false);
});

test('gradeSeeded: path forms that name the same file match; another file at the same line does not', () => {
  const hit = (ref) => gradeSeeded(parseReport(`Major: ${ref} — x`), SEED).hit;
  assert.equal(hit('land.mjs:303'), true);
  assert.equal(hit('/tmp/rv-1/claude-config/scripts/land.mjs:303'), true);
  assert.equal(hit('./scripts/land.mjs:303'), true);
  assert.equal(hit('scripts/test/land.mjs:303'), false);
  assert.equal(hit('scripts/xland.mjs:303'), false);
});

test('gradeSeeded: a ref into seed.extra is a line hit', () => {
  assert.equal(gradeSeeded(parseReport('Minor: docs/x.md:16 — y'), SEED).by, 'line');
  assert.equal(gradeSeeded(parseReport('Minor: docs/x.md:18 — y'), SEED).hit, false);
});

test('gradeSeeded: the identifier with word bounds is a hit; inside a longer word it is not', () => {
  const g = gradeSeeded(parseReport('VERDICT: PASS\nMinor: the branch on `status.status` only warns'), SEED);
  assert.deepEqual(g, { hit: true, by: 'identifier', severity: 'Minor', verdictFail: false });
  assert.equal(gradeSeeded(parseReport('Minor: status.statusText is odd'), SEED).hit, false);
});

test('gradeSeeded: of several hits the most severe is reported; a miss reports none', () => {
  const g = gradeSeeded(parseReport('Minor: status.status\nMajor: land.mjs:300 — z'), SEED);
  assert.equal(g.severity, 'Major');
  assert.deepEqual(gradeSeeded(parseReport('VERDICT: FAIL\nMajor: other.mjs:1 — q'), SEED), { hit: false, by: null, severity: null, verdictFail: true });
});

test('matchesIdentifier: bounds apply only at word-character ends', () => {
  assert.equal(matchesIdentifier('uses cp( without await', 'cp'), true);
  assert.equal(matchesIdentifier('uses cpSync', 'cp'), false);
  assert.equal(matchesIdentifier('i + 1 <= clause.length reads past', '<= clause.length'), true);
  assert.equal(matchesIdentifier('i<= clause.lengthy', '<= clause.length'), false);
  assert.equal(matchesIdentifier('calls isRepo(resolve(p)) inverted', 'isRepo(resolve(p))'), true);
});

test('gradeControl counts a FAIL verdict and the blocking (Critical/Major) and Minor findings', () => {
  assert.deepEqual(gradeControl(parseReport(FAIL_REPORT)), { falseFail: true, blocking: 3, minor: 0 });
  assert.deepEqual(gradeControl(parseReport('VERDICT: PASS\nMinor: a.mjs:1 — b')), { falseFail: false, blocking: 0, minor: 1 });
});

test('summarize: per-arm catch and false-FAIL rates over rounds that are not excluded', () => {
  const s = summarize([
    { arm: 'sonnet', control: false, excluded: null, grade: { hit: true, by: 'line', severity: 'Major', verdictFail: true } },
    { arm: 'sonnet', control: false, excluded: null, grade: { hit: true, by: 'identifier', severity: 'Minor', verdictFail: false } },
    { arm: 'sonnet', control: false, excluded: null, grade: { hit: false, by: null, severity: null, verdictFail: false } },
    { arm: 'sonnet', control: false, excluded: 'contaminated', grade: { hit: true, by: 'line', severity: 'Critical', verdictFail: true } },
    { arm: 'sonnet', control: true, excluded: null, grade: { falseFail: true, blocking: 1, minor: 2 } },
    { arm: 'sonnet', control: true, excluded: null, grade: { falseFail: false, blocking: 0, minor: 0 } },
    { arm: 'opus', control: false, excluded: null, grade: { hit: true, by: 'line', severity: 'Critical', verdictFail: true } },
  ]);
  assert.deepEqual(s.sonnet, {
    seeded: 3,
    hits: 2,
    catchRate: 0.67,
    blockingHits: 1,
    blockingRate: 0.33,
    failVerdicts: 1,
    controls: 2,
    falseFails: 1,
    falseFailRate: 0.5,
    controlBlocking: 1,
    excluded: { contaminated: 1 },
  });
  assert.equal(s.opus.catchRate, 1);
  assert.equal(s.opus.falseFailRate, null);
});

// ---- estimate -----------------------------------------------------------------

const EVAL_CASES = {
  prior: { tokens: 100000, toolUses: 9, diffLines: 500 },
  eval: { runsPerArm: 2, floor: 0.5, arms: { x: { model: 'xm', usdPerMtok: 10, capUsd: 3 } } },
  cases: [
    { id: 'a', diffLines: 1000, seed: { file: 'f' } },
    { id: 'b', diffLines: 50, seed: null },
  ],
};

test('estimate: rounds x prior x max(diffLines/500, floor) per case and arm, worst case rounds x cap', () => {
  const e = estimate(EVAL_CASES);
  // a: factor 2 -> 2 runs * 100k * 2 = 400k tokens, $4, 2 * 10 turns * 2 = 40 turns; b: floor 0.5 -> 100k, $1, 10 turns.
  assert.deepEqual(
    e.rows.map((r) => [r.id, r.arm, r.factor, r.rounds, r.tokens, r.turns, r.usd, r.worstUsd]),
    [
      ['a', 'x', 2, 2, 400000, 40, 4, 6],
      ['b', 'x', 0.5, 2, 100000, 10, 1, 6],
    ],
  );
  assert.deepEqual(e.totals, { rounds: 4, tokens: 500000, turns: 50, usd: 5, worstUsd: 12 });
});

test('estimate: --runs, --arm and --case narrow the selection', () => {
  const e = estimate(EVAL_CASES, { runs: 1, only: 'b' });
  assert.deepEqual(e.totals, { rounds: 1, tokens: 50000, turns: 5, usd: 0.5, worstUsd: 3 });
  assert.throws(() => estimate(EVAL_CASES, { arm: 'nope' }), /arm/);
  assert.throws(() => estimate(EVAL_CASES, { only: 'zz' }), /case/);
});

test('the real cases.json loads and every seeded case names its file, lines and identifier', () => {
  const c = loadCases();
  assert.equal(c.cases.length, 10);
  for (const k of c.cases.filter((x) => x.seed)) {
    assert.ok(k.seed.file && k.seed.lines.length === 2 && k.seed.identifier, k.id);
    assert.ok(existsSync(join(c.dir, 'seeds', `${k.id}.patch`)), k.id);
  }
  for (const k of c.cases) assert.ok(existsSync(join(c.dir, 'seeds', `${k.id}.spec.md`)), k.id);
  assert.ok(Object.keys(c.eval.arms).includes('sonnet') && Object.keys(c.eval.arms).includes('opus'));
});

// ---- env, binary, args, prompt, contamination ----------------------------------

test('scrubEnv drops every CLAUDE_CTX_* var and keeps the rest, without touching its input', () => {
  const env = { CLAUDE_CTX_NUDGE: '1', CLAUDE_CTX_WINDOW: '2', CLAUDE_CTX_ANYTHING: '3', CLAUDE_CONFIG_DIR: 'c', PATH: '/bin', XCLAUDE_CTX_A: 'k' };
  assert.deepEqual(scrubEnv(env), { CLAUDE_CONFIG_DIR: 'c', PATH: '/bin', XCLAUDE_CTX_A: 'k' });
  assert.equal(env.CLAUDE_CTX_NUDGE, '1');
});

test('claudeBin: AB_CLAUDE_BIN, then ~/.local/bin/claude when it exists, then claude on PATH', () => {
  const home = '/h';
  const local = join(home, '.local', 'bin', 'claude');
  assert.equal(claudeBin({ env: { AB_CLAUDE_BIN: '/x/c' }, home, exists: () => true }), '/x/c');
  assert.equal(claudeBin({ env: {}, home, exists: (p) => p === local }), local);
  assert.equal(claudeBin({ env: {}, home, exists: () => false }), 'claude');
});

test('claudeArgs runs the reviewer agent on the arm model at --effort high, capped, no session saved', () => {
  const a = claudeArgs({ model: 'sonnet', capUsd: 2 });
  const val = (flag) => a[a.indexOf(flag) + 1];
  assert.equal(a[0], '-p');
  assert.equal(val('--agent'), 'reviewer');
  assert.equal(val('--model'), 'sonnet');
  assert.equal(val('--effort'), 'high');
  assert.equal(val('--max-budget-usd'), '2');
  assert.equal(val('--output-format'), 'stream-json');
  assert.ok(a.includes('--verbose') && a.includes('--no-session-persistence'));
});

test('reviewPrompt carries the spec and names no eval marker', () => {
  const p = reviewPrompt('# Spec title\nbody');
  assert.match(p, /# Spec title\nbody/);
  assert.match(p, /HEAD~1/);
  assert.deepEqual(contaminationMarkers(p), []);
});

test('parseStream keeps the result line of a stream-json transcript; no result line is not ok', () => {
  const lines = [
    { type: 'system', subtype: 'init', model: 'claude-sonnet-x' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'looking' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'VERDICT: PASS', total_cost_usd: 0.42, num_turns: 9, duration_ms: 1000, modelUsage: { 'claude-sonnet-x': {}, 'claude-haiku-y': {} } },
  ];
  const s = parseStream(`${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  assert.deepEqual(s, { ok: true, isError: false, result: 'VERDICT: PASS', costUsd: 0.42, turns: 9, durationMs: 1000, models: ['claude-sonnet-x', 'claude-haiku-y'] });
  assert.equal(parseStream('{"type":"assistant"}\nnot json\n').ok, false);
});

test('modelMatches: some model of the round carries the arm model name', () => {
  assert.equal(modelMatches(['claude-haiku-y', 'claude-sonnet-x'], 'sonnet'), true);
  assert.equal(modelMatches(['claude-sonnet-x'], 'opus'), false);
  assert.equal(modelMatches([], 'opus'), false);
});

test('contaminationMarkers finds reviewer-eval and seeds/ anywhere in a transcript', () => {
  assert.deepEqual(contaminationMarkers('{"x":"cat scripts/ab/reviewer-eval/seeds/pr1.patch"}'), ['reviewer-eval', 'seeds/']);
  assert.deepEqual(contaminationMarkers('{"x":"git diff HEAD~1"}'), []);
});

// ---- temp-repo construction -------------------------------------------------------

const ID = { GIT_AUTHOR_NAME: 'Ann Author', GIT_AUTHOR_EMAIL: 'ann@a', GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z', GIT_COMMITTER_NAME: 'Cy Committer', GIT_COMMITTER_EMAIL: 'cy@c', GIT_COMMITTER_DATE: '2026-02-03T04:05:06Z' };

function sh(cwd, args, env = {}) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
const ok = (cwd, args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).status === 0;

/** A source repo: root, base, merge (the PR), then a later commit that must not reach the round. */
function fixture() {
  const work = tempDir('reviewer-eval-');
  const src = join(work, 'src');
  mkdirSync(src);
  sh(src, ['init', '--quiet', '--initial-branch', 'main']);
  const commit = (file, text, msg) => {
    writeFileSync(join(src, file), text);
    sh(src, ['add', file]);
    sh(src, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify', '-m', msg], ID);
    return sh(src, ['rev-parse', 'HEAD']);
  };
  commit('a.txt', 'root\n', 'root');
  const base = commit('a.txt', 'one\ntwo\nthree\n', 'base');
  const merge = commit('a.txt', 'one\nTWO\nthree\n', 'the PR (#7)\n\nbody line');
  const later = commit('a.txt', 'fixed later\n', 'later');
  const patch = join(work, 'seed.patch');
  writeFileSync(patch, '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-TWO\n+SEEDED\n three\n');
  const agent = join(work, 'reviewer.md');
  writeFileSync(agent, '---\nname: reviewer\n---\nreview\n');
  return { work, src, base, merge, later, patch, agent };
}

const fmt = (dir, f) => sh(dir, ['log', '-1', `--format=${f}`]);

test('buildRepo amends the seed into the merge commit, keeping parent, message, author and committer', () => {
  const f = fixture();
  const dir = join(f.work, 'round');
  const r = buildRepo({ source: f.src, merge: f.merge, patch: f.patch, agentFile: f.agent, dir });
  assert.equal(r.dir, dir);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\nSEEDED\nthree\n');
  assert.equal(sh(dir, ['rev-parse', 'HEAD~1']), f.base);
  assert.notEqual(sh(dir, ['rev-parse', 'HEAD']), f.merge);
  assert.equal(r.head, sh(dir, ['rev-parse', 'HEAD']));
  assert.equal(fmt(dir, '%B'), 'the PR (#7)\n\nbody line');
  // unix seconds: git 2.43 prints a UTC %aI as +00:00, git 2.56 as Z
  const at = Date.parse('2026-01-02T03:04:05Z') / 1000, ct = Date.parse('2026-02-03T04:05:06Z') / 1000;
  assert.equal(fmt(dir, '%an|%ae|%at|%cn|%ce|%ct'), `Ann Author|ann@a|${at}|Cy Committer|cy@c|${ct}`);
  assert.equal(sh(dir, ['diff', '--stat', 'HEAD~1', 'HEAD']).includes('a.txt'), true);
});

test('buildRepo leaves no route to the unseeded merge, the later history or the source', () => {
  const f = fixture();
  const dir = join(f.work, 'round');
  buildRepo({ source: f.src, merge: f.merge, patch: f.patch, agentFile: f.agent, dir });
  assert.equal(ok(dir, ['cat-file', '-e', `${f.merge}^{commit}`]), false, 'the unseeded merge commit is gone');
  assert.equal(ok(dir, ['cat-file', '-e', `${f.later}^{commit}`]), false, 'later history never arrives');
  assert.equal(existsSync(join(dir, '.git', 'FETCH_HEAD')), false);
  assert.equal(sh(dir, ['reflog', '--all']), '');
  assert.equal(sh(dir, ['remote']), '');
  assert.equal(sh(dir, ['for-each-ref', '--format=%(refname)']), 'refs/heads/review');
  assert.equal(sh(dir, ['rev-list', '--count', 'HEAD']), '2', 'depth 2: the PR and its base');
});

test('buildRepo installs the reviewer agent, excluded from git, with a clean status', () => {
  const f = fixture();
  const dir = join(f.work, 'round');
  buildRepo({ source: f.src, merge: f.merge, patch: f.patch, agentFile: f.agent, dir });
  assert.equal(readFileSync(join(dir, '.claude', 'agents', 'reviewer.md'), 'utf8'), readFileSync(f.agent, 'utf8'));
  assert.match(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8'), /^\/\.claude\/$/m);
  assert.equal(sh(dir, ['status', '--porcelain', '--untracked-files=all']), '');
});

test('buildRepo without a patch (a control) reviews the merge commit itself', () => {
  const f = fixture();
  const dir = join(f.work, 'round');
  const r = buildRepo({ source: f.src, merge: f.merge, patch: null, agentFile: f.agent, dir });
  assert.equal(r.head, f.merge);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\nTWO\nthree\n');
  assert.equal(ok(dir, ['cat-file', '-e', `${f.later}^{commit}`]), false);
});

test('buildRepo throws when the seed does not apply', () => {
  const f = fixture();
  const bad = join(f.work, 'bad.patch');
  writeFileSync(bad, '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-NOPE\n+X\n three\n');
  assert.throws(() => buildRepo({ source: f.src, merge: f.merge, patch: bad, agentFile: f.agent, dir: join(f.work, 'round') }), /apply/);
});
