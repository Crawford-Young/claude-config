// node --test scripts/test/sdlc-metrics.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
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

/** A `get` over canned pages: { 'path fragment': [page1, page2, ...] }. Records its calls. */
function fakeGet(routes) {
  const calls = [];
  const get = async (path) => {
    calls.push(path);
    const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
    const key = Object.keys(routes).find((k) => path.includes(k));
    if (!key) throw new Error(`HTTP 404 ${path}`);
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
      [pr(2, { opened: 400, merged: 300, updated: 3 }), ...full.slice(0, 98), pr(3, { opened: 400, merged: 300, updated: 300 })],
      [pr(4)],
    ],
    '/commits': [[commit(9)]],
    'o/ops/issues?': [[]],
  });
  const { rows } = await collect({ get, owner: 'o', repos: ['a'], ops: 'ops', now: NOW });
  assert.equal(rows[0].merged, 1);
  assert.equal(calls.filter((c) => c.includes('/pulls?')).length, 2);
});

test('countReverts: revert titles plus the PRs that later ones revert, each once', () => {
  const merged = [
    pr(1, { title: 'feat: a thing' }),
    pr(2, { title: 'feat: other' }),
    pr(3, { title: 'Revert "feat: a thing"' }),
    pr(4, { title: 'fix: undo', body: 'Reverts #2.' }),
    pr(5, { title: 'docs: how to revert a PR', body: 'Explains reverts. See #1.' }),
    pr(6, { title: 'revert: old one', body: 'Reverts o/a#900' }),
  ];
  assert.equal(countReverts(merged), 4); // 1, 2, 3, 6
});

test('held wait reads approval issues closed in the window, by the repo they name', async () => {
  const issue = (title, opened, closed, extra = {}) => ({ title, created_at: at(opened), closed_at: at(closed), ...extra });
  const { get } = fakeGet({
    'o/a/pulls?': [[]],
    'o/a-b/pulls?': [[]],
    'o/ops/issues?': [
      [
        issue('owner: approve a#1 thing @abc', 10, 8),
        issue('needs-owner: design review of a#2 (x)', 20, 14),
        issue('owner: approve a-b#3', 9, 8),
        issue('owner step: #836 runbook', 50, 1),
        issue('owner: approve a#4', 900, 800),
        issue('approve a#5', 9, 1, { pull_request: {} }),
      ],
    ],
  });
  const { rows } = await collect({ get, owner: 'o', repos: ['a', 'a-b'], ops: 'ops', now: NOW });
  assert.deepEqual(rows.map((r) => [r.held, r.heldCount]), [[4, 2], [1, 1]]);
  assert.equal(rows[0].lead, null);
});

test('an unreadable approvals repo is said in the output, not shown as zero', async () => {
  const { get } = fakeGet({ 'o/a/pulls?': [[pr(1)]], '/commits': [[commit(12)]] });
  const result = await collect({ get, owner: 'o', repos: ['a'], ops: 'ops', now: NOW });
  assert.equal(result.rows[0].held, null);
  assert.match(render(result), /Held wait not measured: .*404/);
});

test('an unreadable product repo fails the run', async () => {
  const { get } = fakeGet({ 'o/ops/issues?': [[]] });
  await assert.rejects(collect({ get, owner: 'o', repos: ['a'], ops: 'ops', now: NOW }), /404/);
});

test('render: a table row per repo and the slowest stage by name', async () => {
  const { get } = fakeGet({
    'o/a/pulls?': [[pr(1, { opened: 10, merged: 5 }), pr(2, { opened: 5.5, merged: 5, title: 'Revert "x"' })]],
    '/commits': [[commit(10.5)]],
    'o/ops/issues?': [[{ title: 'owner: approve a#1', created_at: at(60), closed_at: at(1) }]],
  });
  const md = render(await collect({ get, owner: 'o', repos: ['a'], ops: 'ops', now: NOW }));
  assert.match(md, /2026-12-15 to 2026-12-22/);
  assert.match(md, /^\| a \| 2 \| 5\.5 h \| 2\.8 h \| 2\.8 h \| 2\.5 d \(1\) \| 50% \(1\) \|$/m);
  assert.match(md, /Slowest stage: held for the owner/);
});
