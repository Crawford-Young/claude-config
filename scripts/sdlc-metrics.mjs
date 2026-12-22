#!/usr/bin/env node
// sdlc-metrics.mjs — speed and quality per repo over a trailing window, as markdown (#492).
//
//   node scripts/sdlc-metrics.mjs [--days 7]
//
// A weekly scheduled task posts the output on the pinned `metrics` issue. That issue is
// public and the approvals repo isn't, so only medians and counts are printed.
//
//   lead time    first commit (or PR open, if earlier) → merge, median
//   build        first commit → PR open, median
//   review + CI  PR open → merge, median; includes any held wait
//   held wait    per PR, the summed open → close time of its approval issues (title says
//                approve/review and names <repo>#<N>) closed in the window, median. A
//                superseded approval adds to its PR's wait; rework between two doesn't
//   reverts      merged PRs titled `Revert…`, plus the merged PRs that a `Reverts #N` body
//                line or, without one, a `Revert "<title>"` title names, ÷ merged PRs
//
// Exit 1 if a product repo can't be read; an unreadable approvals repo is named instead.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { die, isMain, log, parseArgs } from './lib.mjs';

const OWNER = 'Crawford-Young';
const REPOS = ['scheduling-advisor', 'component-library', 'claude-config'];
const OPS = 'company-ops';
const HOUR_MS = 3_600_000;
const PER_PAGE = 100;
const PARALLEL = 8;

const hours = (from, to) => Math.max(0, (Date.parse(to) - Date.parse(from)) / HOUR_MS);

export function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Items of a listing sorted by update, newest first, back to `since`, each once. */
async function updatedSince(get, path, since) {
  const out = new Map(); // an update between two page reads repeats an item
  for (let page = 1; ; page++) {
    const items = await get(`${path}&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${page}`);
    for (const i of items) out.set(i.number, i);
    if (items.length < PER_PAGE || Date.parse(items.at(-1).updated_at) < since) return [...out.values()];
  }
}

async function mapParallel(items, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += PARALLEL) out.push(...(await Promise.all(items.slice(i, i + PARALLEL).map(fn))));
  return out;
}

/** How many of `slug`'s merged PRs are a revert or were reverted by one of the others. */
export function countReverts(merged, slug) {
  const numbers = new Set(merged.map((p) => p.number));
  const hit = new Set();
  for (const p of merged) {
    const isRevert = /^revert\b/i.test(p.title);
    if (isRevert) hit.add(p.number);
    const named = [...(p.body ?? '').matchAll(/^\s*(?:[-*] )?(?:this )?reverts ([\w.-]+\/[\w.-]+)?#(\d+)/gim)]
      .filter((m) => !m[1] || m[1].toLowerCase() === slug.toLowerCase())
      .map((m) => Number(m[2]));
    const title = isRevert && /^revert:?\s+"(.+)"/i.exec(p.title)?.[1];
    if (!named.length && title) {
      // Titles repeat (`chore: version packages`): take the latest one merged before the revert.
      const before = merged.filter((q) => q.title === title && Date.parse(q.merged_at) < Date.parse(p.merged_at));
      if (before.length) named.push(before.reduce((x, y) => (Date.parse(y.merged_at) > Date.parse(x.merged_at) ? y : x)).number);
    }
    for (const n of named) if (numbers.has(n)) hit.add(n);
  }
  return hit.size;
}

/** Hours each of `repo`'s PRs waited on the owner, summed over the approval issues naming it. */
function heldWaits(approvals, repo) {
  const byPr = new Map();
  for (const i of approvals) {
    const prs = new Set([...i.title.matchAll(/([\w.-]+)#(\d+)/g)].filter((m) => m[1] === repo).map((m) => m[2]));
    for (const n of prs) byPr.set(n, (byPr.get(n) ?? 0) + hours(i.created_at, i.closed_at));
  }
  return [...byPr.values()];
}

export async function collect({ get, owner = OWNER, repos = REPOS, ops = OPS, now = Date.now(), days = 7 }) {
  const since = now - days * 24 * HOUR_MS;
  const inWindow = (t) => t && Date.parse(t) >= since && Date.parse(t) <= now;

  let approvals = [];
  let heldError = null;
  try {
    const issues = await updatedSince(get, `repos/${owner}/${ops}/issues?labels=needs-owner&state=closed`, since);
    approvals = issues.filter((i) => !i.pull_request && inWindow(i.closed_at) && /\b(approve|review)\b/i.test(i.title));
  } catch (e) {
    // Never the message itself: it holds the request, or a piece of the private reply.
    heldError = /HTTP \d{3}/.exec(e.stderr ?? '')?.[0] ?? 'unreadable reply';
  }

  const all = { build: [], review: [], held: [] };
  const rows = [];
  for (const repo of repos) {
    const closed = await updatedSince(get, `repos/${owner}/${repo}/pulls?state=closed`, since);
    const merged = closed.filter((p) => inWindow(p.merged_at));
    const times = await mapParallel(merged, async (p) => {
      const commits = await get(`repos/${owner}/${repo}/pulls/${p.number}/commits?per_page=${PER_PAGE}`);
      const start = [p.created_at, ...commits.map((c) => c.commit.author.date)].reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a));
      return { build: hours(start, p.created_at), review: hours(p.created_at, p.merged_at), lead: hours(start, p.merged_at) };
    });
    const held = heldWaits(approvals, repo);
    all.build.push(...times.map((t) => t.build));
    all.review.push(...times.map((t) => t.review));
    all.held.push(...held);
    rows.push({
      repo,
      merged: merged.length,
      lead: median(times.map((t) => t.lead)),
      build: median(times.map((t) => t.build)),
      review: median(times.map((t) => t.review)),
      held: median(held),
      heldCount: held.length,
      reverts: countReverts(merged, `${owner}/${repo}`),
    });
  }
  const stages = [
    { name: 'build (first commit to PR)', values: all.build },
    { name: 'review + CI (PR to merge)', values: all.review },
    { name: 'held for the owner', values: all.held },
  ]
    .filter((s) => s.values.length)
    .map(({ name, values }) => ({ name, median: median(values), count: values.length }));
  return { since, now, rows, stages, heldError };
}

function span(h) {
  if (h === null) return 'none';
  if (h < 1) return `${Math.round(h * 60)} min`;
  return h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} d`;
}

export function render({ since, now, rows, stages, heldError }) {
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const slowest = stages.reduce((a, b) => (a && a.median >= b.median ? a : b), null);
  return [
    `**${day(since)} to ${day(now)}** (medians)`,
    '',
    '| repo | PRs merged | lead time | build | review + CI | held wait (PRs) | reverts |',
    '|---|---|---|---|---|---|---|',
    ...rows.map((r) => {
      const held = heldError ? '?' : r.heldCount ? `${span(r.held)} (${r.heldCount})` : 'none';
      const reverts = r.merged ? `${((100 * r.reverts) / r.merged).toFixed(1)}% (${r.reverts})` : 'none';
      return `| ${[r.repo, r.merged, span(r.lead), span(r.build), span(r.review), held, reverts].join(' | ')} |`;
    }),
    '',
    slowest ? `Slowest stage: ${slowest.name}, median ${span(slowest.median)} across ${slowest.count} PRs.` : 'Nothing merged.',
    ...(heldError ? [`Held wait not measured (${heldError}), so it is not in that comparison.`] : []),
  ].join('\n');
}

if (isMain(import.meta.url)) {
  const { _: extra, days = '7', ...unknown } = parseArgs(process.argv.slice(2));
  if (extra.length || Object.keys(unknown).length || days === true || !(Number(days) > 0)) die('usage: sdlc-metrics.mjs [--days 7]');
  const run = promisify(execFile);
  const get = async (path) => JSON.parse((await run('gh', ['api', path], { maxBuffer: 64 * 1024 * 1024 })).stdout);
  try {
    log(render(await collect({ get, days: Number(days) })));
  } catch (e) {
    die(e.stderr || e.message);
  }
}
