// scripts/test/reflect-gather.test.mjs — a unit's reflect payload, joined on its charge key
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { spawnHarness, tempDir } from './_spawn.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'reflect-gather.mjs');
const lines = (...r) => r.map((x) => JSON.stringify(x)).join('\n') + '\n';
const window = (id, day, title) => lines(
  { type: 'assistant', uuid: `u-${id}`, requestId: id, timestamp: `${day}T10:00:00Z`, sessionId: id,
    message: { id: `m-${id}`, model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: 1 }, content: [] } },
  { type: 'custom-title', sessionId: id, customTitle: title },
);

function fixture() {
  const dir = tempDir('reflect-gather-');
  const proj = join(dir, 'projects', 'C--proj');
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, 'w1.jsonl'), window('w1', '2026-10-03', 'repo-7'));
  writeFileSync(join(proj, 'w2.jsonl'), window('w2', '2026-10-05', 'repo-7'));
  writeFileSync(join(proj, 'w3.jsonl'), window('w3', '2026-10-01', 'other-1'));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  // Backdated commits (the reflog takes the committer date too): one the day
  // before the unit's first window, one minutes into that same UTC day.
  const commit = (file, msg, when) => {
    const env = { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when };
    writeFileSync(join(repo, file), 'x');
    spawnSync('git', ['-C', repo, 'add', '.'], { env });
    spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg], { env });
  };
  spawnSync('git', ['-C', repo, 'init', '-q']);
  commit('old.txt', 'chore: before the unit', '2026-10-02T12:00:00Z');
  commit('f.txt', 'feat: unit work (#7)', '2026-10-03T00:00:05Z');
  commit('g.txt', 'fix: another unit, same day (#8)', '2026-10-03T00:00:10Z');
  return { dir, root: join(dir, 'projects'), repo, proj };
}

test('gathers every window of the unit through the audit filter, with repo activity since its first window', () => {
  const f = fixture();
  const r = spawnHarness(cli, ['repo-7', '--root', f.root, '--repo', f.repo]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /## Per charge[\s\S]*\| issue_repo-7 \| 2 \| 2026-10-03 \| 2026-10-05 \|/);
  assert.match(r.stdout, /## Audit — 2 window\(s\) charged to issue_repo-7, 2 transcripts · \$[\d.]+ over 0 min active of 0 min wall/);
  assert.match(r.stdout, /## Time[\s\S]*\*\*Per charge\*\*[\s\S]*\| issue_repo-7 \| 2 \|/);
  assert.doesNotMatch(r.stdout, /other-1/);
  assert.match(r.stdout, /## Repo activity since 2026-10-03/);
  assert.match(r.stdout, /feat: unit work/, 'a commit on the first window\'s own UTC day is in the window');
  assert.doesNotMatch(r.stdout, /chore: before the unit/);
  assert.doesNotMatch(r.stdout, /another unit, same day/, 'a same-day commit naming another issue is not the unit\'s');
  assert.match(r.stdout, /1 file changed/, 'the diffstat covers only the unit\'s commit');
  assert.doesNotMatch(r.stdout, /checklist/i);
});

/** The 4342ff5e shape (#389): a batch director (a topic charge) whose long window ran two agents
 *  charged to issues, then a 2-request window after /clear in a new file. */
function batchFixture() {
  const dir = tempDir('reflect-gather-');
  const proj = join(dir, 'projects', 'C--proj');
  const sub = join(proj, 'long', 'subagents');
  mkdirSync(sub, { recursive: true });
  const say = (id, sessionId, timestamp) => ({ type: 'assistant', uuid: `u-${id}`, requestId: id, timestamp, sessionId,
    message: { id: `m-${id}`, model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: 1 }, content: [] } });
  const title = (sessionId) => ({ type: 'custom-title', sessionId, customTitle: 'director_topic_batch-368-376' });
  // a minute of work on 11-10, idle for days, a minute more on 11-13
  writeFileSync(join(proj, 'long.jsonl'), lines(say('l1', 'long', '2026-11-10T23:53:00Z'), say('l2', 'long', '2026-11-10T23:54:00Z'),
    say('l3', 'long', '2026-11-13T14:34:00Z'), say('l4', 'long', '2026-11-13T14:35:00Z'), title('long')));
  writeFileSync(join(sub, 'agent-a01.jsonl'), lines(say('a1', 'long', '2026-11-10T23:53:20Z'), say('a2', 'long', '2026-11-10T23:53:40Z')));
  writeFileSync(join(sub, 'agent-a01.meta.json'), JSON.stringify({ agentType: 'implementer', name: 'impl_issue_claude-config-368' }));
  writeFileSync(join(sub, 'agent-a02.jsonl'), lines(say('a3', 'long', '2026-11-10T23:53:50Z')));
  writeFileSync(join(sub, 'agent-a02.meta.json'), JSON.stringify({ agentType: 'recon', description: 'recon_issue_claude-config-369' }));
  writeFileSync(join(proj, 'short.jsonl'), lines(title('short'), say('s1', 'short', '2026-11-13T14:52:49.000Z'), say('s2', 'short', '2026-11-13T14:53:02.500Z')));
  return join(dir, 'projects');
}

test('a batch director gathers the agents run under its windows, listed per charge (#389)', () => {
  const r = spawnHarness(cli, ['director_topic_batch-368-376', '--root', batchFixture()]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /## Audit — 2 window\(s\) charged to topic_batch-368-376, 4 transcripts/);
  assert.match(r.stdout, /\nAgents under its windows, per charge: issue_claude-config-368 \(2 requests, \$[\d.]+\), issue_claude-config-369 \(1 request, \$[\d.]+\)\n/);
  assert.match(r.stdout, /## Per charge[^\n]*\n[\s\S]*\| issue_claude-config-368 \| 1 \|[\s\S]*\| issue_claude-config-369 \| 1 \|/);
  assert.match(r.stdout, /## Per agent type\n[^\n]*\n[^\n]*\n(\| (implementer|recon) \| 1 \|[^\n]*\n){2}/);
});

test('a batch director\'s Time covers every kept window: the long one before /clear and the short one after (#389)', () => {
  const r = spawnHarness(cli, ['director_topic_batch-368-376', '--root', batchFixture()]);
  assert.equal(r.status, 0, r.stderr);
  // long: 23:53 11-10 to 14:35 11-13 (3762 min wall, 2 min active); short: 13.5s of both
  assert.match(r.stdout, /## Audit — [^\n]* over 2 min active of 3762 min wall\n/);
  assert.match(r.stdout, /## Time\nwall 62\.7h · \*\*active 2\.2m\*\*/);
  assert.match(r.stdout, /\*\*Sessions\*\*[^\n]*\n[^\n]*\n[^\n]*\n\| 2026-11-10 \| director_topic_batch-368-376 \| 62\.7h \| 2\.0m \|/);
  assert.match(r.stdout, /\| 2026-11-13 \| director_topic_batch-368-376 \| 13\.5s \| 13\.5s \|/);
});

/** A reused director name (#422): two batches' windows share one title, each with its own named subagent. */
function reusedNameFixture() {
  const dir = tempDir('reflect-gather-');
  const proj = join(dir, 'projects', 'C--proj');
  mkdirSync(proj, { recursive: true });
  const say = (id, sessionId, timestamp) => ({ type: 'assistant', uuid: `u-${id}`, requestId: id, timestamp, sessionId,
    message: { id: `m-${id}`, model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: 1 }, content: [] } });
  for (const [id, day, agent] of [['old', '2026-10-01', 'impl_issue_claude-config-1'], ['new', '2026-11-16', 'impl_issue_claude-config-2']]) {
    const sub = join(proj, id, 'subagents');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(proj, `${id}.jsonl`), lines(say(`${id}1`, id, `${day}T10:00:00Z`), { type: 'custom-title', sessionId: id, customTitle: 'director_topic_batch-1-2' }));
    writeFileSync(join(sub, 'agent-a01.jsonl'), lines(say(`${id}a`, id, `${day}T10:00:30Z`)));
    writeFileSync(join(sub, 'agent-a01.meta.json'), JSON.stringify({ agentType: 'implementer', name: agent }));
  }
  return { dir, root: join(dir, 'projects') };
}

test('--since YYYY-MM-DD reaches the audit: a reused director name gathers only that batch (#422)', () => {
  const f = reusedNameFixture();
  const all = spawnHarness(cli, ['director_topic_batch-1-2', '--root', f.root]);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /## Audit — 2 window\(s\) charged to topic_batch-1-2/);
  assert.match(all.stdout, /issue_claude-config-1 /);
  assert.match(all.stdout, /issue_claude-config-2 /);
  const r = spawnHarness(cli, ['director_topic_batch-1-2', '--root', f.root, '--since', '2026-11-16']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /## Audit — 1 window\(s\) charged to topic_batch-1-2/);
  const agents = r.stdout.match(/Agents under its windows, per charge: [^\n]*/)?.[0] ?? '';
  assert.match(agents, /issue_claude-config-2 /);
  assert.doesNotMatch(agents, /issue_claude-config-1 /);
});

test('a rev-form --since is not forwarded to the audit (it takes only a date); the repo activity still uses it (#422)', () => {
  const f = reusedNameFixture();
  const repo = fixture().repo;
  const rev = spawnSync('git', ['-C', repo, 'rev-parse', '--short', 'HEAD~1'], { encoding: 'utf8' }).stdout.trim();
  const r = spawnHarness(cli, ['director_topic_batch-1-2', '--root', f.root, '--repo', repo, '--since', rev]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /## Audit — 2 window\(s\) charged to topic_batch-1-2/);
  assert.match(r.stdout, new RegExp(`## Repo activity since ${rev}`));
});

test('a renamed window with no priced requests reports, not crashes', () => {
  const f = fixture();
  writeFileSync(join(f.proj, 'w4.jsonl'), lines({ type: 'custom-title', sessionId: 'w4', customTitle: 'repo-9' }));
  const r = spawnHarness(cli, ['repo-9', '--root', f.root, '--repo', f.repo]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /TypeError/);
  assert.match(r.stdout, /no priced requests in windows charged to issue_repo-9/);
});

test('auditFailure: a failed spawn (null stderr) still yields text and a non-zero code', async () => {
  const { auditFailure } = await import('../reflect-gather.mjs');
  assert.deepEqual(auditFailure({ status: null, stderr: null, error: new Error('spawn ENOENT') }), { text: 'spawn ENOENT\n', code: 1 });
  assert.deepEqual(auditFailure({ status: 1, stderr: 'no session named x\n' }), { text: 'no session named x\n', code: 1 });
});

test('matchDebt: an issue matches when its title or body names a touched path, on a path boundary', async () => {
  const { matchDebt } = await import('../reflect-gather.mjs');
  const issues = [
    { number: 1, title: 'flaky retry in scripts/lib.mjs', body: '' },
    { number: 2, title: 'cleanup', body: 'see `hooks/a.mjs` and skills/x/SKILL.md' },
    { number: 3, title: 'unrelated', body: 'metadata.md is stale' },
    { number: 4, title: 'null body', body: null },
  ];
  const r = matchDebt(issues, ['scripts/lib.mjs', 'hooks/a.mjs', 'skills/x/SKILL.md', 'data.md', 'a.md']);
  assert.deepEqual(r.matched, [
    { number: 1, title: 'flaky retry in scripts/lib.mjs', paths: ['scripts/lib.mjs'] },
    { number: 2, title: 'cleanup', paths: ['hooks/a.mjs', 'skills/x/SKILL.md'] },
  ]);
  assert.equal(r.other, 2);
});

test('matchDebt: a path cited with a directory prefix or a blob URL still matches', async () => {
  const { matchDebt } = await import('../reflect-gather.mjs');
  const issues = [
    { number: 1, title: 'see claude-config/scripts/lib.mjs', body: '' },
    { number: 2, title: 'x', body: 'at ~/code/x/scripts/lib.mjs:12' },
    { number: 3, title: 'x', body: 'https://github.com/o/r/blob/main/scripts/lib.mjs#L3' },
    { number: 4, title: 'x', body: 'myscripts/lib.mjs is different' },
  ];
  const r = matchDebt(issues, ['scripts/lib.mjs']);
  assert.deepEqual(r.matched.map((m) => m.number), [1, 2, 3]);
});

test('matchDebt: a root-level touched file does not match a same-named file in a directory', async () => {
  const { matchDebt } = await import('../reflect-gather.mjs');
  const issues = [
    { number: 1, title: 'x', body: 'scripts/README.md is stale' },
    { number: 2, title: 'README.md is stale', body: '' },
  ];
  assert.deepEqual(matchDebt(issues, ['README.md']).matched.map((m) => m.number), [2]);
});

test('fetchDebt: passes a timeout to gh and flags a list at the limit as possibly truncated', async () => {
  const { fetchDebt, renderDebt } = await import('../reflect-gather.mjs');
  let opts;
  fetchDebt('/r', (_c, _a, o) => ((opts = o), { status: 0, stdout: '[]' }));
  assert.ok(opts.timeout > 0 && opts.timeout <= 30000);
  const full = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ number: i, title: 't', body: '' })));
  assert.equal(fetchDebt('/r', () => ({ status: 0, stdout: full })).truncated, true);
  assert.equal(fetchDebt('/r', () => ({ status: 0, stdout: '[]' })).truncated, false);
  assert.match(renderDebt({ matched: [], other: 200, truncated: true }), /may be truncated/);
  assert.match(fetchDebt('/r', () => ({ status: null, error: new Error('spawnSync gh ETIMEDOUT') })).error, /ETIMEDOUT/);
});

test('debtSection: files the fixture repo committed reach matchDebt, so the matching issue prints', async () => {
  const { debtSection } = await import('../reflect-gather.mjs');
  const f = fixture();
  const issues = [
    { number: 11, title: 'f.txt is a mess', body: '' },
    { number: 12, title: 'old.txt predates the unit', body: '' },
    { number: 13, title: 'elsewhere', body: 'nothing here' },
  ];
  const out = debtSection(f.repo, ['f.txt'], () => ({ status: 0, stdout: JSON.stringify(issues) }));
  assert.equal(out, '- #11 f.txt is a mess (f.txt)\n2 other open debt issue(s) not naming touched files');
});

test('parseUnit / namesIssue: an issue, epic or pr charge (any form) gives the issue; (#N) and <prefix>#N match on a boundary', async () => {
  const { parseUnit, namesIssue } = await import('../reflect-gather.mjs');
  assert.deepEqual(parseUnit('impl_issue_claude-config-137'), { prefix: 'claude-config', issue: '137' });
  assert.deepEqual(parseUnit('manager_epic_strate-105'), { prefix: 'strate', issue: '105' });
  assert.deepEqual(parseUnit('review_pr_strate-31'), { prefix: 'strate', issue: '31' });
  assert.equal(parseUnit('lead_repo_strate'), null, 'a repo charge names no issue');
  assert.equal(parseUnit('researcher_topic_pricing-5'), null, 'a topic ending in a number names no issue');
  assert.deepEqual(parseUnit('claude-config-137'), { prefix: 'claude-config', issue: '137' });
  assert.deepEqual(parseUnit('ticket-claude-config-137'), { prefix: 'claude-config', issue: '137' });
  assert.deepEqual(parseUnit('epic-dog-eat-dog-4'), { prefix: 'dog-eat-dog', issue: '4' });
  assert.deepEqual(parseUnit('harness_claude-config_e176_t137_review-r2'), { prefix: 'claude-config', issue: '137' }, 'a tree name gives its ticket');
  assert.deepEqual(parseUnit('harness_dog-eat-dog_e4'), { prefix: 'dog-eat-dog', issue: '4' });
  assert.equal(parseUnit('harness_claude-config_impl'), null, 'a repo lead names no issue');
  assert.equal(parseUnit('scratch'), null);
  assert.equal(parseUnit('director-strate-5'), null, 'a director scope ending in a number names no issue');
  assert.equal(parseUnit('general-fix-12'), null);
  assert.equal(parseUnit(''), null);
  const u = parseUnit('claude-config-17');
  assert.ok(namesIssue('fix x (#17)', u));
  assert.ok(namesIssue('rule-history line for claude-config#17', u));
  assert.ok(!namesIssue('fix x (#170)', u), '#17 is not #170');
  assert.ok(!namesIssue('fix x (#7)', parseUnit('r-17')) );
  assert.ok(!namesIssue('see strate#17', u), 'another repo\'s #17');
  assert.ok(!namesIssue('see claude-config#170', u));
  assert.ok(!namesIssue('fix x (#1)', parseUnit('claude-config-13')));
});

test('namesIssue: a body trailer line (Refs #N, Closes #M, #N) names the issue; a passing mention does not', async () => {
  const { parseUnit, namesIssue } = await import('../reflect-gather.mjs');
  const u = parseUnit('dog-eat-dog-17');
  assert.ok(namesIssue('feat: wave A burst\n\nWhat: x\nRefs #17', u));
  assert.ok(namesIssue('fix: y\n\nCloses #16, #17', u));
  assert.ok(namesIssue('fix: y\n\nfixes #17', u));
  assert.ok(!namesIssue('feat: z\n\nRefs #170', u), '#17 is not #170');
  assert.ok(!namesIssue('feat: z\n\nRefs strate#17', u), 'another repo\'s #17');
  assert.ok(!namesIssue('feat: z\n\nNext: look at #17 later', u), 'a mention outside a reference line');
});

test('a commit naming the issue only in its body trailer is the unit\'s, and its files feed the diffstat and debt match', async () => {
  const { parseUnit, groupedCommits, commitChanges } = await import('../reflect-gather.mjs');
  const f = fixture();
  const when = '2026-10-04T09:00:00Z';
  const env = { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when };
  writeFileSync(join(f.repo, 'h.txt'), 'x');
  spawnSync('git', ['-C', f.repo, 'add', '.'], { env });
  spawnSync('git', ['-C', f.repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'feat: trailer-only work', '-m', 'What: h\nRefs #7'], { env });
  const r = spawnHarness(cli, ['repo-7', '--root', f.root, '--repo', f.repo]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /feat: trailer-only work/);
  assert.match(r.stdout, /feat: unit work \(#7\)/);
  assert.match(r.stdout, /2 files changed/);
  assert.doesNotMatch(r.stdout, /no commits naming #7/);
  const { commits, other } = groupedCommits(f.repo, '2026-10-03T00:00:00Z', [parseUnit('repo-7')]);
  assert.equal(other, 1, 'the (#8) commit stays out');
  assert.deepEqual(commitChanges(f.repo, commits).files.sort(), ['f.txt', 'h.txt'], 'the debt match runs over the trailer commit\'s files too');
});

test('bare, typed and agent-named windows of one charge gather together', () => {
  const f = fixture();
  writeFileSync(join(f.proj, 'w7.jsonl'), window('w7', '2026-10-04', 'ticket-repo-7'));
  writeFileSync(join(f.proj, 'w8.jsonl'), window('w8', '2026-10-04', 'impl_issue_repo-7'));
  for (const name of ['ticket-repo-7', 'repo-7', 'review_issue_repo-7']) {
    const r = spawnHarness(cli, [name, '--root', f.root, '--repo', f.repo]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /## Audit — 4 window\(s\) charged to issue_repo-7, 4 transcripts/, name);
    assert.match(r.stdout, /## Repo activity since 2026-10-03/, name);
    assert.match(r.stdout, /feat: unit work \(#7\)/, name);
    assert.doesNotMatch(r.stdout, /another unit, same day/, name);
  }
});

test('a repo with no commit naming the issue says so and counts the window\'s other commits; no debt matches', () => {
  const f = fixture();
  writeFileSync(join(f.proj, 'w5.jsonl'), window('w5', '2026-10-03', 'repo-9'));
  const r = spawnHarness(cli, ['repo-9', '--root', f.root, '--repo', f.repo]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no commits naming #9 since 2026-10-03 \(2 other commit\(s\) in the window\)/);
  assert.match(r.stdout, /### .*repo\n\(no commits naming #9, so no debt matched\)/);
  const bounded = spawnHarness(cli, ['repo-7', '--root', f.root, '--repo', f.repo, '--since', '2026-10-09']);
  assert.match(bounded.stdout, /no commits naming #7 since 2026-10-09 \(0 other commit\(s\) in the window\)/, 'an explicit --since bounds the window');
});

test('--issue attributes commits to that issue whatever the session name ends in; a bad value fails', () => {
  const f = fixture();
  writeFileSync(join(f.proj, 'w6.jsonl'), window('w6', '2026-10-03', 'repo-queue'));
  const r = spawnHarness(cli, ['repo-queue', '--issue', '8', '--root', f.root, '--repo', f.repo]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /fix: another unit, same day \(#8\)/);
  assert.doesNotMatch(r.stdout, /feat: unit work/);
  assert.match(r.stdout, /\(1 other commit\(s\) in the window, not naming #8\)/);
  const over = spawnHarness(cli, ['repo-7', '--issue', '8', '--root', f.root, '--repo', f.repo]);
  assert.match(over.stdout, /fix: another unit, same day \(#8\)/, '--issue overrides the trailing number');
  assert.doesNotMatch(over.stdout, /feat: unit work/);
  const bad = spawnHarness(cli, ['repo-queue', '--issue', 'abc', '--root', f.root, '--repo', f.repo]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--issue/);
});

test('fetchDebt: parses gh JSON, and turns every failure into an error string instead of throwing', async () => {
  const { fetchDebt } = await import('../reflect-gather.mjs');
  const ok = fetchDebt('/r', () => ({ status: 0, stdout: '[{"number":3,"title":"t","body":"b"}]' }));
  assert.deepEqual(ok, { issues: [{ number: 3, title: 't', body: 'b' }], truncated: false });
  assert.match(fetchDebt('/r', () => ({ status: null, error: new Error('spawn gh ENOENT') })).error, /spawn gh ENOENT/);
  assert.match(fetchDebt('/r', () => ({ status: 1, stderr: 'gh auth login required\n' })).error, /gh auth login required/);
  assert.match(fetchDebt('/r', () => ({ status: 0, stdout: 'not json' })).error, /./);
});

test('renderDebt: lists matches with paths and counts the rest; reports the empty and error cases', async () => {
  const { renderDebt } = await import('../reflect-gather.mjs');
  assert.equal(
    renderDebt({ matched: [{ number: 5, title: 'T', paths: ['a.mjs', 'b.mjs'] }], other: 2 }),
    '- #5 T (a.mjs, b.mjs)\n2 other open debt issue(s) not naming touched files',
  );
  assert.equal(renderDebt({ matched: [], other: 0 }), '(no open debt issues)');
  assert.equal(renderDebt({ matched: [], other: 3 }), '(none name touched files)\n3 other open debt issue(s) not naming touched files');
  assert.equal(renderDebt({ error: 'gh not found' }), '(debt lookup skipped: gh not found)');
});

test('the gather prints the debt section per repo whatever gh answers, and still exits 0', () => {
  const f = fixture();
  const r = spawnHarness(cli, ['repo-7', '--root', f.root, '--repo', f.repo]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /## Open debt in touched code\n[\s\S]*### .*repo\n(- #|\(|\d+ other)/);
});

test('an unknown session name fails with the audit filter\'s message', () => {
  const f = fixture();
  const r = spawnHarness(cli, ['repo-404', '--root', f.root]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /nothing charged to issue_repo-404/);
});

test('commitChanges lists a renamed file under its new path, so a debt issue naming it still matches', async () => {
  const { commitChanges } = await import('../reflect-gather.mjs');
  const repo = tempDir('reflect-gather-mv-');
  const g = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);
  g('init', '-q');
  writeFileSync(join(repo, 'old.mjs'), 'export const a = 1;\n'.repeat(20));
  g('add', '.'); g('commit', '-qm', 'base');
  g('mv', 'old.mjs', 'new.mjs'); g('commit', '-qm', 'move (#7)');
  const sha = g('rev-parse', '--short', 'HEAD').stdout.toString().trim();
  const { files } = commitChanges(repo, [{ sha }]);
  assert.ok(files.includes('new.mjs'), `files: ${JSON.stringify(files)}`);
  assert.ok(!files.some((f) => f.includes('=>')), 'no rename arrows');
});

/** A batch director (topic charge) that ran agents charged to repo#1 and repo#2, and a repo holding their
 *  commits plus an unrelated one in the same days (#397). */
function directorRepoFixture() {
  const dir = tempDir('reflect-gather-');
  const proj = join(dir, 'projects', 'C--proj');
  const sub = join(proj, 'd', 'subagents');
  mkdirSync(sub, { recursive: true });
  const say = (id, ts) => ({ type: 'assistant', uuid: `u-${id}`, requestId: id, timestamp: ts, sessionId: 'd',
    message: { id: `m-${id}`, model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: 1 }, content: [] } });
  writeFileSync(join(proj, 'd.jsonl'), lines(say('d1', '2026-10-05T10:00:00Z'), { type: 'custom-title', sessionId: 'd', customTitle: 'director_topic_batch-1-2' }));
  for (const [file, n] of [['a01', 1], ['a02', 2]]) {
    writeFileSync(join(sub, `agent-${file}.jsonl`), lines(say(`t${n}`, `2026-10-05T10:0${n}:00Z`)));
    writeFileSync(join(sub, `agent-${file}.meta.json`), JSON.stringify({ agentType: 'implementer', name: `impl_issue_repo-${n}` }));
  }
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  spawnSync('git', ['-C', repo, 'init', '-q']);
  const commit = (file, msg, when) => {
    const env = { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when };
    writeFileSync(join(repo, file), 'x');
    spawnSync('git', ['-C', repo, 'add', '.'], { env });
    spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg], { env });
  };
  commit('one.txt', 'feat: first charge (#1)', '2026-10-05T11:00:00Z');
  commit('two.txt', 'feat: second charge (#2)', '2026-10-05T12:00:00Z');
  commit('other.txt', 'feat: another session\'s work (#99)', '2026-10-05T13:00:00Z');
  return { root: join(dir, 'projects'), repo };
}

test('a batch director\'s repo activity lists only commits naming its agents\' issues, grouped per charge (#397)', () => {
  const f = directorRepoFixture();
  const r = spawnHarness(cli, ['director_topic_batch-1-2', '--root', f.root, '--repo', f.repo]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /#### issue_repo-1\n[0-9a-f]+ feat: first charge \(#1\)\n/);
  assert.match(r.stdout, /#### issue_repo-2\n[0-9a-f]+ feat: second charge \(#2\)\n/);
  assert.doesNotMatch(r.stdout, /another session's work/);
  assert.match(r.stdout, /2 files changed/, 'the diffstat covers the two charges\' commits only');
  assert.match(r.stdout, /\(1 other commit\(s\) in the window, naming none of the batch's issues\)/);
});

test('a batch director\'s debt section follows its agents\' commit files (#397)', async () => {
  const { chargeUnits } = await import('../reflect-gather.mjs');
  assert.deepEqual(chargeUnits(['topic_batch-1-2', 'issue_repo-1', 'issue_repo-2', 'topic_other'], 'topic_batch-1-2').map((u) => u.charge),
    ['issue_repo-1', 'issue_repo-2'], 'the director\'s own key and topic charges are no unit');
  const f = directorRepoFixture();
  const r = spawnHarness(cli, ['director_topic_batch-1-2', '--root', f.root, '--repo', f.repo]);
  assert.doesNotMatch(r.stdout, /no commits naming/, 'the debt section reads the union of the charges\' commits, not an empty set');
});

test('#436: a stray-window warning from audit reaches reflect-gather\'s stderr on a successful run', () => {
  const dir = tempDir('reflect-gather-');
  const proj = join(dir, 'projects', 'C--proj');
  const sub = join(proj, 'w', 'subagents');
  mkdirSync(sub, { recursive: true });
  const say = (id, ts) => ({ type: 'assistant', uuid: `u-${id}`, requestId: id, timestamp: ts, sessionId: 'w',
    message: { id: `m-${id}`, model: 'claude-opus-5', usage: { input_tokens: 10, output_tokens: 1 }, content: [] } });
  writeFileSync(join(proj, 'w.jsonl'), lines(say('w1', '2026-11-16T10:00:00Z'), { type: 'custom-title', sessionId: 'w', customTitle: 'director_topic_batch-381-390' }));
  writeFileSync(join(sub, 'agent-a01.jsonl'), lines(say('a1', '2026-11-16T10:00:30Z')));
  writeFileSync(join(sub, 'agent-a01.meta.json'), JSON.stringify({ agentType: 'implementer', name: 'impl_issue_repo-401' }));
  const r = spawnHarness(cli, ['director_topic_batch-381-390', '--root', join(dir, 'projects')]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /impl_issue_repo-401 is #401, outside batch 381-390 — window probably reused without a \/rename/);
});
