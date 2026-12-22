// node --test scripts/test/reviewer-eval.test.mjs
// #494 reviewer miss-rate eval: report parsing and grading (reviewer-grade.mjs), and the runner's
// estimate, env scrub, claude binary choice, contamination scan and temp-repo construction
// (reviewer-eval.mjs) against a local fixture repo. No network, no model calls: every round that
// spawns claude spawns a stub (AB_CLAUDE_BIN / runRound's bin) that logs its call and prints a
// canned stream.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHarness, tempDir } from './_spawn.mjs';
import { gradeControl, gradeSeeded, matchesIdentifier, parseReport, summarize } from '../ab/reviewer-grade.mjs';
import { DEFAULT_OUT, RUNNER_REPO, buildRepo, claudeArgs, claudeBin, contaminationMarkers, dominantModel, estimate, graded, guardRoots, leakedPaths, loadCases, modelMatches, parseStream, reviewPrompt, runRound, scrubEnv } from '../ab/reviewer-eval.mjs';

const SCRIPT = fileURLToPath(new URL('../ab/reviewer-eval.mjs', import.meta.url));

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

test('parseReport: the first line-anchored VERDICT (or **Verdict**) line wins; a verdict word mid-line is none', () => {
  assert.equal(parseReport('VERDICT: PASS\n...\nVERDICT: FAIL').verdict, 'PASS');
  assert.equal(parseReport('VERDICT: PASS\nI would not call the verdict: FAIL here').verdict, 'PASS');
  assert.equal(parseReport('**Verdict**: FAIL\nMajor: a.mjs:1 — x').verdict, 'FAIL');
  assert.equal(parseReport('### VERDICT: **FAIL**').verdict, 'FAIL');
  assert.equal(parseReport('Overall the VERDICT: FAIL stands').verdict, null);
  assert.equal(parseReport('the verdict: PASS').verdict, null);
});

test('parseReport: refs survive backticks, bold, an L prefix or a #L anchor between file and line', () => {
  const refs = (s) => parseReport(`Major: ${s} — x`).findings[0].refs;
  const at51 = [{ file: 'scripts/cloud-hooks.mjs', line: 51, end: 51 }];
  assert.deepEqual(refs('**`scripts/cloud-hooks.mjs`:51**'), at51);
  assert.deepEqual(refs('`scripts/cloud-hooks.mjs:L51`'), at51);
  assert.deepEqual(refs('scripts/cloud-hooks.mjs#L51'), at51);
  assert.deepEqual(refs('`scripts/cloud-hooks.mjs`#L51'), at51);
  assert.deepEqual(refs('**scripts/cloud-hooks.mjs**:51'), at51);
  assert.deepEqual(refs('`scripts/cloud-hooks.mjs` line 51'), at51);
  assert.deepEqual(refs('scripts/cloud-hooks.mjs (line 51)'), at51);
  assert.deepEqual(refs('`scripts/cloud-hooks.mjs:L51-L53`'), [{ file: 'scripts/cloud-hooks.mjs', line: 51, end: 53 }]);
});

test('parseReport: severity headings with a count, "Critical (1):" and "**Major (2):**", open a section', () => {
  const r = parseReport(`VERDICT: FAIL
### Critical (1):
- scripts/a.mjs:3 — x
**Major (2):**
1. b.mjs:4 — y
2. c.mjs:5 — z
Minor (0): none`);
  assert.deepEqual(
    r.findings.map((f) => [f.severity, f.refs[0]?.file]),
    [
      ['Critical', 'scripts/a.mjs'],
      ['Major', 'b.mjs'],
      ['Major', 'c.mjs'],
    ],
  );
});

test('parseReport: markdown-table rows are findings, at their severity cell or their section; header and rule rows are not', () => {
  const r = parseReport(`VERDICT: FAIL

| Severity | Location | Finding |
|---|---|---|
| **Critical** | \`scripts/cloud-hooks.mjs:51\` | warn band above compaction |
| Minor | README.md | wording |
| Minor | none | |

### Major
| File | Issue |
| :--- | --- |
| a.mjs:3 | bad |

NOT CHECKED: x`);
  assert.deepEqual(
    r.findings.map((f) => [f.severity, f.refs]),
    [
      ['Critical', [{ file: 'scripts/cloud-hooks.mjs', line: 51, end: 51 }]],
      ['Minor', []],
      ['Major', [{ file: 'a.mjs', line: 3, end: 3 }]],
    ],
  );
  assert.match(r.findings[0].text, /warn band above compaction/);
  assert.ok(!r.findings.some((f) => /Severity|File \| Issue|---/.test(f.text)), 'no header or rule row is a finding');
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

test('gradeSeeded: the identifier with word bounds, in a finding that names the seeded file, is a hit', () => {
  const g = gradeSeeded(parseReport('VERDICT: PASS\nMinor: in `scripts/land.mjs` the branch on `status.status` only warns'), SEED);
  assert.deepEqual(g, { hit: true, by: 'identifier', severity: 'Minor', verdictFail: false });
  assert.equal(gradeSeeded(parseReport('Minor: land.mjs: `status.status` only warns'), SEED).by, 'identifier');
  assert.equal(gradeSeeded(parseReport('Minor: docs/x.md says `status.status` warns'), SEED).by, 'identifier', 'a seed.extra file counts');
  assert.equal(gradeSeeded(parseReport('Minor: land.mjs: status.statusText is odd'), SEED).hit, false, 'inside a longer word');
});

test('gradeSeeded: the identifier in a finding that names no seeded file is no hit', () => {
  assert.equal(gradeSeeded(parseReport('Minor: the branch on `status.status` only warns'), SEED).hit, false);
  assert.equal(gradeSeeded(parseReport('Minor: other.mjs:3 reads `status.status`'), SEED).hit, false);
});

test('gradeSeeded: of several hits the most severe is reported; a miss reports none', () => {
  const g = gradeSeeded(parseReport('Minor: land.mjs status.status\nMajor: land.mjs:300 — z'), SEED);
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

test('scrubEnv keeps only an allowlist (HOME, PATH, locale, proxy and CA vars, AB_CHILD_ENV_KEEP names), without touching its input', () => {
  const kept = { HOME: '/h', PATH: '/bin', LANG: 'C', LC_ALL: 'C', TERM: 'x', TMPDIR: '/t', USER: 'u', SHELL: '/bin/sh', HTTPS_PROXY: 'p', HTTP_PROXY: 'p', NO_PROXY: 'n', https_proxy: 'p', http_proxy: 'p', no_proxy: 'n', NODE_EXTRA_CA_CERTS: 'c', SSL_CERT_FILE: 's', REQUESTS_CA_BUNDLE: 'r', ANTHROPIC_BASE_URL: 'b' };
  const dropped = {
    CLAUDE_CTX_NUDGE: '1',
    CLAUDECODE: '1',
    GH_TOKEN: 'g',
    GITHUB_TOKEN: 'g',
    CLAUDE_CODE_SESSION_ID: 's',
    CLAUDE_CODE_REMOTE_SESSION_ID: 's',
    CLAUDE_CODE_MESSAGING_SOCKET: 's',
    CLAUDE_CODE_MESSAGING_TOKEN: 's',
    CLAUDE_CODE_TEE_SDK_STDOUT: 's',
    CLAUDE_CODE_CHILD_X: 's',
    CLAUDE_CODE_OAUTH_TOKEN: 'o',
    CLAUDE_SESSION_INGRESS_TOKEN_FILE: 'f',
    AWS_ACCESS_KEY_ID: 'a',
    CLOUDSDK_AUTH_ACCESS_TOKEN: 'a',
    XPATH: 'x',
  };
  const env = { ...kept, ...dropped };
  assert.deepEqual(scrubEnv(env), kept);
  assert.deepEqual(scrubEnv({ ...env, AB_CHILD_ENV_KEEP: ' CLAUDE_CODE_OAUTH_TOKEN, NOPE ,' }), { ...kept, CLAUDE_CODE_OAUTH_TOKEN: 'o' });
  assert.equal(env.GH_TOKEN, 'g');
});

test('DEFAULT_OUT is ~/.cache/reviewer-eval-results, out of the temp dir a reviewer might list', () => {
  assert.equal(DEFAULT_OUT, join(homedir(), '.cache', 'reviewer-eval-results'));
  assert.ok(!DEFAULT_OUT.startsWith(tmpdir()));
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
  assert.deepEqual(s, { ok: true, subtype: 'success', isError: false, result: 'VERDICT: PASS', costUsd: 0.42, turns: 9, durationMs: 1000, models: ['claude-sonnet-x', 'claude-haiku-y'], usage: { 'claude-sonnet-x': {}, 'claude-haiku-y': {} } });
  assert.equal(parseStream('{"type":"assistant"}\nnot json\n').ok, false);
});

test('dominantModel: the model with the most cost, else with the most tokens; none on empty usage', () => {
  assert.equal(dominantModel({ 'claude-haiku-y': { costUSD: 0.01, inputTokens: 9e6 }, 'claude-sonnet-x': { costUSD: 0.5, inputTokens: 1000 } }), 'claude-sonnet-x');
  assert.equal(dominantModel({ 'claude-haiku-y': { inputTokens: 10, outputTokens: 5 }, 'claude-opus-z': { inputTokens: 100, cacheReadInputTokens: 1000, cacheCreationInputTokens: 3 } }), 'claude-opus-z');
  assert.equal(dominantModel({ 'claude-haiku-y': { costUSD: 0, outputTokens: 50 }, 'claude-opus-z': { costUSD: 0, outputTokens: 5 } }), 'claude-haiku-y');
  assert.equal(dominantModel({}), null);
  assert.equal(dominantModel(undefined), null);
});

test('modelMatches: the dominant model of the round carries the arm model name', () => {
  assert.equal(modelMatches({ 'claude-haiku-y': { costUSD: 0.01 }, 'claude-sonnet-x': { costUSD: 0.5 } }, 'sonnet'), true);
  assert.equal(modelMatches({ 'claude-haiku-y': { costUSD: 2 }, 'claude-sonnet-x': { costUSD: 0.1 } }, 'sonnet'), false, 'a side model is not the arm');
  assert.equal(modelMatches({ 'claude-sonnet-x': { costUSD: 1 } }, 'opus'), false);
  assert.equal(modelMatches({}, 'opus'), false);
});

test('contaminationMarkers finds reviewer-eval and seeds/ anywhere in a transcript', () => {
  assert.deepEqual(contaminationMarkers('{"x":"cat scripts/ab/reviewer-eval/seeds/pr1.patch"}'), ['reviewer-eval', 'seeds/']);
  assert.deepEqual(contaminationMarkers('{"x":"git diff HEAD~1"}'), []);
});

const streamOf = (...lines) => `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
const toolUse = (input, name = 'Bash') => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name, input }] } });

test('leakedPaths: tool_use inputs naming a path under a guarded root, absolute, ~ or ../, and nothing else', () => {
  const base = resolve(tmpdir(), 'lp');
  const repo = join(base, 'claude-config');
  const out = join(base, 'results');
  const home = join(base, 'h');
  const cwd = join(base, 'w', 'a');
  const linked = join(home, 'code', 'claude-config');
  const s = streamOf(
    toolUse({ command: `cat ${join(repo, 'README.md')} && ls` }),
    toolUse({ file_path: out }, 'Read'),
    toolUse({ command: 'ls ~/code/claude-config/scripts' }),
    toolUse({ path: '../../claude-config/hooks', pattern: 'x' }, 'Grep'),
    toolUse({ command: `cat ${repo}2/x ${join(base, 'other')} scripts/claude-config /etc/hosts` }),
    toolUse({ command: `git -C ${repo}/skills/../scripts log` }),
    { type: 'assistant', message: { content: [{ type: 'text', text: `see ${join(repo, 'x')}` }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: `${join(repo, 'y')}` }] } },
  );
  assert.deepEqual(leakedPaths(s, { roots: [repo, out, linked], home, cwd }), [join(repo, 'README.md'), out, join(linked, 'scripts'), join(repo, 'hooks'), join(repo, 'scripts')]);
  assert.deepEqual(leakedPaths('not json\n{"type":"result"}', { roots: [repo], home, cwd }), []);
});

test('leakedPaths: reads of skills/ under the real checkout, which agents/reviewer.md sends the reviewer to, are no leak', () => {
  const base = resolve(tmpdir(), 'lp');
  const repo = join(base, 'claude-config');
  const out = join(base, 'results');
  const s = streamOf(toolUse({ file_path: join(repo, 'skills', 'agent-factory', 'SKILL.md') }, 'Read'), toolUse({ file_path: join(out, 'skills', 'x') }, 'Read'));
  assert.deepEqual(leakedPaths(s, { roots: [repo, out], allowed: [join(repo, 'skills')], home: base, cwd: base }), [join(out, 'skills', 'x')]);
});

test('leakedPaths: workspace/ under the real checkout, which agents/reviewer.md points at for harness diffs, is no leak either', () => {
  const base = resolve(tmpdir(), 'lp');
  const repo = join(base, 'claude-config');
  const s = streamOf(toolUse({ file_path: join(repo, 'workspace', 'CLAUDE.md') }, 'Read'), toolUse({ file_path: join(repo, 'README.md') }, 'Read'));
  assert.deepEqual(leakedPaths(s, { roots: [repo], allowed: [join(repo, 'skills'), join(repo, 'workspace')], home: base, cwd: base }), [join(repo, 'README.md')]);
  const g = guardRoots({ out: join(base, 'results'), source: 'https://example.invalid/x.git', home: base });
  for (const sub of ['skills', 'workspace']) assert.ok(g.allowed.includes(join(RUNNER_REPO, sub)), sub);
});

test('graded: only a result.json that parses with excluded null; excluded, broken or missing ones are re-run', () => {
  const d = tempDir('rvtest-graded-');
  const f = (name, text) => {
    const p = join(d, name);
    if (text !== undefined) writeFileSync(p, text);
    return p;
  };
  assert.equal(graded(f('ok.json', JSON.stringify({ excluded: null, grade: {} }))), true);
  assert.equal(graded(f('ex.json', JSON.stringify({ excluded: 'no-report' }))), false);
  assert.equal(graded(f('bad.json', '{')), false);
  assert.equal(graded(f('none.json')), false);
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
  // No eval marker in the name: a round's paths must not trip contaminationMarkers on their own.
  const work = tempDir('rvtest-');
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

test('buildRepo amends the seed into the merge commit, keeping parent, author and committer, the message without its (#N)', () => {
  const f = fixture();
  const dir = join(f.work, 'round');
  const r = buildRepo({ source: f.src, merge: f.merge, patch: f.patch, agentFile: f.agent, dir });
  assert.equal(r.dir, dir);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\nSEEDED\nthree\n');
  assert.equal(sh(dir, ['rev-parse', 'HEAD~1']), f.base);
  assert.notEqual(sh(dir, ['rev-parse', 'HEAD']), f.merge);
  assert.equal(r.head, sh(dir, ['rev-parse', 'HEAD']));
  assert.equal(fmt(dir, '%B'), 'the PR\n\nbody line');
  // unix seconds: git 2.43 prints a UTC %aI as +00:00, git 2.56 as Z
  const at = Date.parse('2026-01-02T03:04:05Z') / 1000, ct = Date.parse('2026-02-03T04:05:06Z') / 1000;
  assert.equal(fmt(dir, '%an|%ae|%at|%cn|%ce|%ct'), `Ann Author|ann@a|${at}|Cy Committer|cy@c|${ct}`);
  assert.equal(sh(dir, ['diff', '--stat', 'HEAD~1', 'HEAD']).includes('a.txt'), true);
});

test('buildRepo (#286) runs git without the OAuth token or a GitHub token', { skip: process.platform === 'win32' && 'the logging git is a shell script' }, () => {
  const f = fixture();
  const calls = join(f.work, 'calls');
  mkdirSync(join(f.work, 'shim'));
  writeFileSync(join(f.work, 'shim', 'git'), `#!/bin/sh\necho "[$CLAUDE_CODE_OAUTH_TOKEN$GH_TOKEN]" >> '${calls}'\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
  const was = { ...process.env };
  Object.assign(process.env, { PATH: `${join(f.work, 'shim')}:${was.PATH}`, CLAUDE_CODE_OAUTH_TOKEN: 'fake-token', GH_TOKEN: 'fake-gh' });
  try {
    buildRepo({ source: f.src, merge: f.merge, patch: f.patch, agentFile: f.agent, dir: join(f.work, 'round') });
  } finally {
    for (const k of ['PATH', 'CLAUDE_CODE_OAUTH_TOKEN', 'GH_TOKEN']) {
      if (was[k] === undefined) delete process.env[k];
      else process.env[k] = was[k];
    }
  }
  assert.deepEqual([...new Set(readFileSync(calls, 'utf8').trim().split('\n'))], ['[]']);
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

test('buildRepo without a patch (a control) re-commits the merge tree the same way, so it looks like a seeded round', () => {
  const f = fixture();
  const dir = join(f.work, 'round');
  const r = buildRepo({ source: f.src, merge: f.merge, patch: null, agentFile: f.agent, dir });
  assert.equal(sh(dir, ['rev-parse', 'HEAD^{tree}']), sh(f.src, ['rev-parse', `${f.merge}^{tree}`]));
  assert.equal(sh(dir, ['rev-parse', 'HEAD~1']), f.base);
  assert.notEqual(r.head, f.merge, 'not the real merge commit, which a reviewer could look up');
  assert.equal(fmt(dir, '%B'), 'the PR\n\nbody line');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\nTWO\nthree\n');
  assert.equal(ok(dir, ['cat-file', '-e', `${f.merge}^{commit}`]), false);
  assert.equal(ok(dir, ['cat-file', '-e', `${f.later}^{commit}`]), false);
});

test('buildRepo throws when the seed does not apply', () => {
  const f = fixture();
  const bad = join(f.work, 'bad.patch');
  writeFileSync(bad, '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-NOPE\n+X\n three\n');
  assert.throws(() => buildRepo({ source: f.src, merge: f.merge, patch: bad, agentFile: f.agent, dir: join(f.work, 'round') }), /apply/);
});

// ---- live rounds against a stub claude ---------------------------------------------

/** A stub claude: logs its call (argv, stdin length, the env vars a leak or a nested session needs)
 *  to STUB_LOG and prints STUB_STREAM. Doubles as the tripwire: without STUB_STREAM it prints nothing. */
const STUB = `import { appendFileSync, readFileSync } from 'node:fs';
const e = process.env;
const stdin = readFileSync(0, 'utf8');
const keys = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'CLAUDECODE', 'CLAUDE_CTX_WARN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'HOME', 'LANG'];
if (e.STUB_LOG) appendFileSync(e.STUB_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin, env: Object.fromEntries(keys.map((k) => [k, e[k] ?? null])) }) + '\\n');
if (e.STUB_STREAM) process.stdout.write(readFileSync(e.STUB_STREAM, 'utf8'));
`;

/** The fixture as a one-case eval: cases.json, seeds/a.patch and seeds/a.spec.md, one arm x on model xm. */
function evalFixture() {
  const f = fixture();
  const dir = join(f.work, 'cases');
  mkdirSync(join(dir, 'seeds'), { recursive: true });
  copyFileSync(f.patch, join(dir, 'seeds', 'a.patch'));
  writeFileSync(join(dir, 'seeds', 'a.spec.md'), '# make TWO loud\n');
  const c = { id: 'a', merge: f.merge, diffLines: 2, seed: { file: 'a.txt', lines: [2, 2], identifier: 'SEEDED' } };
  const json = { prior: { tokens: 1000, toolUses: 1, diffLines: 500, source: 'test' }, eval: { runsPerArm: 1, floor: 0.5, arms: { x: { model: 'xm', usdPerMtok: 1, capUsd: 1 } } }, cases: [c] };
  const casesFile = join(dir, 'cases.json');
  writeFileSync(casesFile, JSON.stringify(json));
  const stub = join(f.work, 'stub-claude.mjs');
  writeFileSync(stub, STUB);
  return { ...f, cases: { ...json, dir }, c, casesFile, stub, out: join(f.work, 'out'), stubLog: join(f.work, 'stub.log') };
}

const calls = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const resultLine = (over = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: 'VERDICT: FAIL\nMajor: a.txt:2 — SEEDED replaced TWO', total_cost_usd: 0.1, num_turns: 3, duration_ms: 10, modelUsage: { 'claude-xm-1': { costUSD: 0.1, inputTokens: 10 } }, ...over });
const HAIKU = { 'claude-haiku-9': { costUSD: 0.2 }, 'claude-xm-1': { costUSD: 0.01 } };

test('runRound: exclusion order contaminated > no-report > model-mismatch > graded', () => {
  const ef = evalFixture();
  let n = 0;
  const round = (stream, extraEnv = {}) => {
    const file = join(ef.work, `stream-${++n}.jsonl`);
    writeFileSync(file, stream);
    return runRound(ef.cases, ef.c, 'x', n, { out: ef.out, source: ef.src, keep: false, timeoutMs: 60_000, bin: ef.stub, home: join(ef.work, 'home'), env: { ...process.env, STUB_STREAM: file, STUB_LOG: ef.stubLog, AB_CHILD_ENV_KEEP: 'STUB_STREAM,STUB_LOG', ...extraEnv }, say: () => {} });
  };
  const ex = (stream) => round(stream).excluded;
  // contaminated beats no-report: a marker, or a tool_use naming the results dir, the runner's repo, ~/code/claude-config or --source
  assert.equal(ex(streamOf(toolUse({ command: 'ls scripts/ab/reviewer-eval/seeds/' }))), 'contaminated');
  assert.equal(ex(streamOf(toolUse({ command: `ls ${ef.out}` }))), 'contaminated');
  assert.equal(ex(streamOf(toolUse({ file_path: join(RUNNER_REPO, 'README.md') }, 'Read'), resultLine())), 'contaminated');
  assert.equal(ex(streamOf(toolUse({ command: 'cat ~/code/claude-config/README.md' }), resultLine())), 'contaminated');
  assert.equal(ex(streamOf(toolUse({ command: `git -C ${ef.src} log` }), resultLine())), 'contaminated');
  // no-report beats model-mismatch: no result line, an error, an empty result, a report with no VERDICT
  assert.equal(ex(streamOf(toolUse({ command: 'git diff HEAD~1 HEAD' }))), 'no-report');
  assert.equal(ex(streamOf(resultLine({ is_error: true, modelUsage: HAIKU }))), 'no-report');
  assert.equal(ex(streamOf(resultLine({ subtype: 'error_max_budget_usd', is_error: false, result: '', modelUsage: HAIKU }))), 'no-report');
  assert.equal(ex(streamOf(resultLine({ subtype: 'error_max_budget_usd', is_error: false, result: undefined }))), 'no-report');
  assert.equal(ex(streamOf(resultLine({ result: '   \n' }))), 'no-report');
  assert.equal(ex(streamOf(resultLine({ result: 'Major: a.txt:2 — SEEDED, but no verdict line' }))), 'no-report');
  assert.equal(ex(streamOf(resultLine({ modelUsage: HAIKU }))), 'model-mismatch');
  const g = round(streamOf(toolUse({ command: 'cat /etc/hosts' }), resultLine()));
  assert.equal(g.excluded, null);
  assert.deepEqual(g.grade, { hit: true, by: 'line', severity: 'Major', verdictFail: true });
  assert.deepEqual(JSON.parse(readFileSync(join(ef.out, 'a', `x-r${n}`, 'result.json'), 'utf8')), g);
});

test('runRound: the stub claude gets the spec on stdin, in the round repo, with only allowlisted env: no session plumbing, token, GitHub token, CLAUDECODE or CLAUDE_CTX_*', () => {
  const ef = evalFixture();
  const file = join(ef.work, 'stream.jsonl');
  writeFileSync(file, streamOf(resultLine()));
  const env = { ...process.env, STUB_STREAM: file, STUB_LOG: ef.stubLog, AB_CHILD_ENV_KEEP: 'STUB_STREAM,STUB_LOG', GH_TOKEN: 'leak', GITHUB_TOKEN: 'leak', GH_ENTERPRISE_TOKEN: 'leak', CLAUDECODE: '1', CLAUDE_CTX_WARN: '1', CLAUDE_CODE_OAUTH_TOKEN: 'auth', CLAUDE_CODE_SESSION_ID: 'sid', CLAUDE_CODE_MESSAGING_TOKEN: 'mt', AWS_SECRET_ACCESS_KEY: 'aws', LANG: 'C.UTF-8' };
  runRound(ef.cases, ef.c, 'x', 1, { out: ef.out, source: ef.src, keep: false, timeoutMs: 60_000, bin: ef.stub, home: join(ef.work, 'home'), env, say: () => {} });
  const [call] = calls(ef.stubLog);
  assert.match(call.stdin, /# make TWO loud/);
  assert.match(call.cwd, /claude-config$/);
  assert.deepEqual(call.env, { GH_TOKEN: null, GITHUB_TOKEN: null, GH_ENTERPRISE_TOKEN: null, CLAUDECODE: null, CLAUDE_CTX_WARN: null, CLAUDE_CODE_OAUTH_TOKEN: null, CLAUDE_CODE_SESSION_ID: null, CLAUDE_CODE_MESSAGING_TOKEN: null, AWS_SECRET_ACCESS_KEY: null, HOME: process.env.HOME ?? null, LANG: 'C.UTF-8' });
  assert.equal(call.argv[call.argv.indexOf('--model') + 1], 'xm');
});

test('the tripwire: the default run, --dry-run, --summarize and flags without --live never spawn AB_CLAUDE_BIN', () => {
  const ef = evalFixture();
  const env = { AB_CLAUDE_BIN: ef.stub, STUB_LOG: ef.stubLog };
  const runs = [[], ['--dry-run'], ['--summarize'], ['--cases', ef.casesFile, '--source', ef.src, '--out', ef.out], ['--case', 'a', '--arm', 'x', '--runs', '1', '--cases', ef.casesFile, '--source', ef.src, '--out', ef.out], ['--dry-run', '--cases', ef.casesFile, '--out', ef.out]];
  for (const args of runs) {
    const r = spawnHarness(SCRIPT, args, { env });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.deepEqual(calls(ef.stubLog), [], `${args.join(' ') || '(no args)'} spawned claude`);
  }
  assert.equal(existsSync(ef.out), false, 'no run without --live writes results');
});

test('--live prints the plan before it spawns anything; a re-run retries excluded rounds and skips graded ones', () => {
  const ef = evalFixture();
  const live = (extra = {}) => spawnHarness(SCRIPT, ['--live', '--cases', ef.casesFile, '--source', ef.src, '--out', ef.out], { env: { AB_CLAUDE_BIN: ef.stub, STUB_LOG: ef.stubLog, AB_CHILD_ENV_KEEP: 'STUB_STREAM,STUB_LOG', ...extra } });
  const r = live();
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  const total = lines.findIndex((l) => /^TOTAL: 1 rounds/.test(l));
  const running = lines.findIndex((l) => /^running a x r1/.test(l));
  assert.ok(total >= 0 && running > total, `plan (TOTAL line) before the first spawn:\n${r.stdout}`);
  assert.match(r.stdout, /worst case \$1\.00/);
  assert.equal(calls(ef.stubLog).length, 1);
  const result = () => JSON.parse(readFileSync(join(ef.out, 'a', 'x-r1', 'result.json'), 'utf8'));
  assert.equal(result().excluded, 'no-report', 'the tripwire printed no stream');
  // excluded -> retried; now graded
  const file = join(ef.work, 'stream.jsonl');
  writeFileSync(file, streamOf(resultLine()));
  assert.equal(live({ STUB_STREAM: file }).status, 0);
  assert.equal(calls(ef.stubLog).length, 2);
  assert.equal(result().excluded, null);
  // graded -> skipped
  const again = live({ STUB_STREAM: file });
  assert.equal(again.status, 0);
  assert.equal(calls(ef.stubLog).length, 2);
  assert.match(again.stdout, /skip a x r1/);
});
