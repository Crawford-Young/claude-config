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
//   held wait    approval issue open → close, median, for issues closed in the window
//                whose title says approve/review and names <repo>#<N>
//   reverts      merged PRs titled `Revert…`, plus merged PRs those (or a `Reverts #N`
//                body) revert, ÷ merged PRs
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

/** Items of a listing sorted by update, newest first, back to `since`. */
async function updatedSince(get, path, since) {
  const out = [];
  for (let page = 1; ; page++) {
    const items = await get(`${path}&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${page}`);
    out.push(...items);
    if (items.length < PER_PAGE || Date.parse(items.at(-1).updated_at) < since) return out;
  }
}

async function mapParallel(items, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += PARALLEL) out.push(...(await Promise.all(items.slice(i, i + PARALLEL).map(fn))));
  return out;
}

/** How many merged PRs are a revert or were reverted by one of the others. */
export function countReverts(merged) {
  const hit = new Set();
  for (const p of merged) {
    const isRevert = /^revert\b/i.test(p.title);
    if (isRevert) hit.add(p.number);
    const number = Number(/^Reverts (?:[\w.-]+\/[\w.-]+)?#(\d+)/im.exec(p.body ?? '')?.[1]);
    const title = isRevert && /^revert:?\s+"(.+)"/i.exec(p.title)?.[1];
    for (const q of merged) if (q !== p && (q.number === number || q.title === title)) hit.add(q.number);
  }
  return hit.size;
}

export async function collect({ get, owner = OWNER, repos = REPOS, ops = OPS, now = Date.now(), days = 7 }) {
  const since = now - days * 24 * HOUR_MS;
  const inWindow = (t) => t && Date.parse(t) >= since && Date.parse(t) <= now;

  let approvals = [];
  let heldError = null;
  try {
    const issues = await updatedSince(get, `repos/${owner}/${ops}/issues?labels=needs-owner&state=closed`, since);
    approvals = issues.filter((i) => !i.pull_request && inWindow(i.closed_at) && /approve|review/i.test(i.title));
  } catch (e) {
    heldError = e.message.split('\n')[0];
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
    const held = approvals
      .filter((i) => [...i.title.matchAll(/([\w.-]+)#\d+/g)].some((m) => m[1] === repo))
      .map((i) => hours(i.created_at, i.closed_at));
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
      reverts: countReverts(merged),
    });
  }
  const stages = [
    ['build (first commit to PR)', median(all.build)],
    ['review + CI (PR to merge)', median(all.review)],
    ['held for the owner', median(all.held)],
  ].filter(([, h]) => h !== null);
  return { since, now, rows, stages, heldError };
}

function span(h) {
  if (h === null) return 'none';
  if (h < 1) return `${Math.round(h * 60)} min`;
  return h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} d`;
}

export function render({ since, now, rows, stages, heldError }) {
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const slowest = stages.reduce((a, b) => (a && a[1] >= b[1] ? a : b), null);
  return [
    `**${day(since)} to ${day(now)}** (medians)`,
    '',
    '| repo | PRs merged | lead time | build | review + CI | held wait (approvals) | reverts |',
    '|---|---|---|---|---|---|---|',
    ...rows.map((r) => {
      const held = heldError ? '?' : r.heldCount ? `${span(r.held)} (${r.heldCount})` : 'none';
      const reverts = r.merged ? `${Math.round((100 * r.reverts) / r.merged)}% (${r.reverts})` : 'none';
      return `| ${[r.repo, r.merged, span(r.lead), span(r.build), span(r.review), held, reverts].join(' | ')} |`;
    }),
    '',
    slowest ? `Slowest stage: ${slowest[0]}, median ${span(slowest[1])} across all repos.` : 'Nothing merged.',
    ...(heldError ? [`Held wait not measured: ${heldError}`] : []),
  ].join('\n');
}

if (isMain(import.meta.url)) {
  const { days = 7 } = parseArgs(process.argv.slice(2));
  if (!(Number(days) > 0)) die('usage: sdlc-metrics.mjs [--days 7]');
  const run = promisify(execFile);
  const get = async (path) => JSON.parse((await run('gh', ['api', path], { maxBuffer: 64 * 1024 * 1024 })).stdout);
  try {
    log(render(await collect({ get, days: Number(days) })));
  } catch (e) {
    die(e.stderr || e.message);
  }
}
