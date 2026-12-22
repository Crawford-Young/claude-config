// node --test scripts/test/sdlc-metrics.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnHarness } from './_spawn.mjs';
import { collect, countReverts, median, render } from '../sdlc-metrics.mjs';

const NOW = Date.parse('2026-12-22T00:00:00Z');
const at = (hoursAgo) => new Date(NOW - hoursAgo * 3_600_000).toISOString();

/** A closed PR as `pulls?state=closed` lists it; ages are hours before NOW. */
const pr = (number, { opened = 10, merged = 5, updated = merged ?? 1, title = `feat: ${number}`, body = null } = {}) => ({
  number,
  title,
  body,
  created_at: at(opened),
  merged_at: merged === null ? null : at(merged),
  updated_at: at(updated ?? 1),
});
const commit = (hoursAgo) => ({ commit: { author: { date: at(hoursAgo) } } });

/** What promisify(execFile) rejects with when `gh api` fails. */
const ghError = (path) => Object.assign(new Error(`Command failed: gh api ${path}\ngh: Not Found (HTTP 404)\n`), { stderr: 'gh: Not Found (HTTP 404)\n' });

/** A `get` over canned pages: { 'path fragment': [page1, page2, ...] }. Records its calls. */
function fakeGet(routes) {
  const calls = [];
  const get = async (path) => {
    calls.push(path);
    const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
    const key = Object.keys(routes).find((k) => path.includes(k));
    if (!key) throw ghError(path);
    return routes[key][page - 1] ?? [];
  };
  return { get, calls };
}

test('median: odd, even, empty', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
});

test('lead time runs from the first commit, or from the PR when that opened first', async () => {
  const { get } = fakeGet({
    'o/a/pulls?': [[pr(1, { opened: 10, merged: 5 }), pr(2, { opened: 10, merged: 5 })]],
    'o/a/pulls/1/commits': [[commit(9), commit(30)]],
    'o/a/pulls/2/commits': [[commit(6)]],
    'o/ops/issues?': [[]],
  });
  const { rows } = await collect({ get, owner: 'o', repos: ['a'], ops: 'ops', now: NOW });
  assert.equal(rows[0].merged, 2);
  assert.equal(rows[0].lead, 15); // 25h and 5h
  assert.equal(rows[0].build, 10); // 20h and 0h
  assert.equal(rows[0].review, 5);
});

test('counts only PRs merged inside the window, and stops paging once updates predate it', async () => {
  const full = Array.from({ length: 99 }, (_, i) => pr(100 + i, { merged: null, updated: 2 }));
  const { get, calls } = fakeGet({
    'o/a/pulls?': [
      [...full, pr(1, { merged: 5 })],
      // 1 again: an update between two page reads shifts it onto the next page. 5 merged after `now`.
      [pr(2, { opened: 400, merged: 300, updated: 3 }), pr(1, { merged: 5 }), pr(5, { merged: -1 }), ...full.slice(0, 96), pr(3, { opened: 400, merged: 300, updated: 300 })],
      [pr(4)],
    ],
    '/commits': [[commit(9)]],
    'o/ops/issues?': [[]],
  });
  const { rows } = await collect({ get, owner: 'o', repos: ['a'], ops: 'ops', now: NOW });
  assert.equal(rows[0].merged, 1);
  assert.equal(calls.filter((c) => c.includes('/pulls?')).length, 2);
  for (const c of calls.filter((c) => /pulls\?|issues\?/.test(c))) assert.match(c, /state=closed.*sort=updated&direction=desc/);
  assert.ok(calls.some((c) => c.includes('issues?labels=needs-owner&')));
});

test('every merged PR is timed, past one parallel batch', async () => {
  const { get } = fakeGet({ 'o/a/pulls?': [Array.from({ length: 20 }, (_, i) => pr(i + 1, { opened: i < 8 ? 6 : 10 }))], '/commits': [[]], 'o/ops/issues?': [[]] });
  const { rows } = await collect({ get, owner: 'o', repos: ['a'], ops: 'ops', now: NOW });
  assert.equal(rows[0].review, 5); // 8 at 1h, 12 at 5h
});

test('countReverts: revert titles plus the PRs they or a body name, each once', () => {
  const merged = [
    pr(1, { title: 'feat: a thing', merged: 9 }),
    pr(2, { title: 'feat: other' }),
    pr(3, { title: 'Revert "feat: a thing"', merged: 8 }),
    pr(4, { title: 'fix: undo', body: 'Undo two.\r\n\r\nReverts #2.\r\n- reverts o/a#7\r\nThis reverts #8' }),
    pr(5, { title: 'docs: how to revert a PR', body: 'Explains reverts. See #1.' }),
    pr(6, { title: 'revert: old one', body: 'Reverts other/b#5' }),
    pr(7),
    pr(8),
  ];
  assert.equal(countReverts(merged, 'o/a'), 6); // 1, 2, 3, 6, 7, 8
});

test('countReverts: a repeated title counts only the PR that was reverted', () => {
  const title = 'chore: version packages';
  const same = [pr(1, { title, merged: 9 }), pr(2, { title, merged: 7 }), pr(3, { title, merged: 3 })];
  assert.equal(countReverts([...same, pr(4, { title: `Revert "${title}"`, merged: 5 })], 'o/a'), 2); // 2, 4
  assert.equal(countReverts([...same, pr(4, { title: `Revert "${title}"`, merged: 5, body: 'Reverts o/a#1' })], 'o/a'), 2); // 1, 4
});

test('held wait sums, per PR, the approval issues that name it and closed in the window', async () => {
  let number = 0;
  const issue = (title, opened, closed, extra = {}) => ({ number: ++number, title, created_at: at(opened), closed_at: at(closed), ...extra });
  const { get } = fakeGet({
    'o/a/pulls?': [[]],
    'o/a-b/pulls?': [[]],
    'o/ops/issues?': [
      [
        issue('owner: approve a#1 thing @abc', 10, 8),
        issue('owner: approve a#1 thing @old', 15, 13, { state_reason: 'not_planned' }), // superseded
        issue('needs-owner: design review of a#2 (x)', 20, 14),
        issue('owner: approve a-b#3 + a-b#6', 9, 8),
        issue('owner step: set the preview env var for a#7', 50, 1),
        issue('owner step: merge the reviewed a#8', 50, 1),
        issue('owner: approve a#4', 900, 800),
        issue('approve a#5', 9, 1, { pull_request: {} }),
      ],
    ],
  });
  const { rows } = await collect({ get, owner: 'o', repos: ['a', 'a-b'], ops: 'ops', now: NOW });
  assert.deepEqual(rows.map((r) => [r.held, r.heldCount]), [[5, 2], [1, 2]]);
  assert.equal(rows[0].lead, null);
});

test('an unreadable approvals repo is said in the output, not shown as zero', async () => {
  const { get } = fakeGet({ 'o/a/pulls?': [[pr(1)]], '/commits': [[commit(12)]] });
  const result = await collect({ get, owner: 'o', repos: ['a'], ops: 'ops', now: NOW });
  assert.equal(result.rows[0].held, null);
  assert.match(render(result), /across 1 PRs\.\nHeld wait not measured \(HTTP 404\)/);
  assert.doesNotMatch(render(result), /ops|gh api/);
});

test('an approvals reply that is not JSON never reaches the output', async () => {
  const get = async (path) => (path.includes('/ops/') ? JSON.parse('SECRET title') : []);
  const md = render(await collect({ get, owner: 'o', repos: ['a'], ops: 'ops', now: NOW }));
  assert.match(md, /Held wait not measured \(unreadable reply\)/);
  assert.doesNotMatch(md, /SECRET/);
});

test('an unreadable product repo fails the run', async () => {
  const { get } = fakeGet({ 'o/ops/issues?': [[]] });
  await assert.rejects(collect({ get, owner: 'o', repos: ['a'], ops: 'ops', now: NOW }), /404/);
});

test('render: a table row per repo and the slowest stage by name', async () => {
  const { get } = fakeGet({
    'o/a/pulls?': [[pr(1, { opened: 10, merged: 5 }), pr(2, { opened: 5.5, merged: 5, title: 'Revert "x"' })]],
    '/commits': [[commit(10.5)]],
    'o/ops/issues?': [[{ number: 1, title: 'owner: approve a#1', created_at: at(60), closed_at: at(1) }]],
  });
  const md = render(await collect({ get, owner: 'o', repos: ['a'], ops: 'ops', now: NOW }));
  assert.match(md, /2026-12-15 to 2026-12-22/);
  assert.match(md, /^\| a \| 2 \| 5\.5 h \| 2\.8 h \| 2\.8 h \| 2\.5 d \(1\) \| 50\.0% \(1\) \|$/m);
  assert.match(md, /Slowest stage: held for the owner, median 2\.5 d across 1 PRs\./);
});

test('stages take their medians across repos', async () => {
  const { get } = fakeGet({
    'o/a/pulls?': [[pr(1, { opened: 10, merged: 9 })]],
    'o/b/pulls?': [[pr(2, { opened: 10, merged: 7 })]],
    'o/a/pulls/1/commits': [[commit(14)]],
    'o/b/pulls/2/commits': [[commit(18)]],
    'o/ops/issues?': [[]],
  });
  const { stages } = await collect({ get, owner: 'o', repos: ['a', 'b'], ops: 'ops', now: NOW });
  assert.deepEqual(stages.map((s) => [s.median, s.count]), [[6, 2], [2, 2]]);
});

test('bad arguments print the usage instead of measuring another window', () => {
  const script = fileURLToPath(new URL('../sdlc-metrics.mjs', import.meta.url));
  for (const args of [['--days'], ['--days', '-3'], ['--days=14'], ['--days', '0'], ['14']]) {
    const r = spawnHarness(script, args, { env: { PATH: '' } });
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /usage: sdlc-metrics/, args.join(' '));
  }
});
