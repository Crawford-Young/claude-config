#!/usr/bin/env node
// board.mjs — issue status on the "All tickets" board (user project 7, claude-config#149).
//
//   node board.mjs start <ref> [--priority <Urgent|High|Medium|Low>] [--target <YYYY-MM-DD>]
//                                                           grab: in-progress label + In Progress + fields
//   node board.mjs set <ref> <todo|in-progress|review|qa|done>
//   node board.mjs sweep [--apply]
//
// <ref> is <repo>#N, owner/repo#N or an issue URL; the owner defaults to Crawford-Young.
// start also stamps the issue fields (#396), ids read from repository.issueFields: Start date = today
// when empty (never overwritten); Priority and Target date only from their flags. A bad flag value
// exits nonzero before any gh call; a flag naming a field or option the repo lacks, after the label,
// status and other fields. It prints `Fields: <ref> ...` with each field's value or `empty`; a repo
// without the fields still starts, and a failing fields read or write prints `not set: <gh error>`, rc 0.
// start/set add the issue to the board (item-add is idempotent), set the Status, then
// read it back by item node id; a mismatch exits nonzero. `set done` refuses an OPEN
// issue, because the board's Auto-close workflow would close it.
//
// sweep: (1) always adds every open issue of a live repo (topic `board`) that has no item
// on the board — the board's Item-added workflow lands it in Todo. (2) prints
// `drift <ref> <current> -> <derived>` for every Issue item, any repo:
//   closed → Done (skipped in `prod`-topic repos: the QA pass is human)
//   open with an open closing PR → Review;  `in-progress` label → In Progress;  else Todo
// Also drift: a closed issue still labelled `in-progress` (prod repos too; board item or not, found by
// repo query in every live repo); --apply removes the label.
// Items added in the same run are not drift-checked (no status until Item-added fires).
// --apply sets and reads back each drifted item. Exit nonzero only when gh fails.
//
// Review on PR open and Done on close are the board's own workflows; this script only
// repairs drift. Review is "Pull request linked to issue" (Edit → Status=Review → Save and
// turn on); it fires only on the link event, so after a reconfig re-link the PR (remove
// and re-add `Closes #N`) — a save replays nothing (claude-config#149). Reads avoid search and the project `items` index where they lag: repos
// come from `gh repo list` filtered locally, and a single item reads back by node id.
// BOARD_GH (a JSON argv prefix) replaces `gh` in tests.

import { spawnSync } from 'node:child_process';
import { die, isMain, log, parseArgs } from './lib.mjs';

// verified: 2026-10
const OWNER = 'Crawford-Young';
const PROJECT_NUMBER = '7';
const PROJECT_ID = 'PVT_kwHOCI55484BmvMX';
const STATUS_FIELD_ID = 'PVTSSF_lAHOCI55484BmvMXzhlW-U0';
export const STATUS = {
  todo: { name: 'Todo', id: 'f75ad846' },
  'in-progress': { name: 'In Progress', id: '47fc9ee4' },
  review: { name: 'Review', id: '00c726f9' },
  qa: { name: 'QA', id: 'dce02d7a' },
  done: { name: 'Done', id: '98236657' },
};
const KEY_BY_NAME = Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [v.name, k]));
const USAGE =
  'usage: board.mjs start <ref> [--priority <Urgent|High|Medium|Low>] [--target <YYYY-MM-DD>] | set <ref> <todo|in-progress|review|qa|done> | sweep [--apply]';
const PRIORITIES = ['Urgent', 'High', 'Medium', 'Low'];

// Issue fields (#396). The shapes follow GitHub's issue-fields preview and were not checked against
// the live schema: correct them here, in these two constants only.
const ISSUE_FIELDS_QUERY =
  'query($owner:String!, $repo:String!, $number:Int!){repository(owner:$owner, name:$repo){issueFields(first:50){nodes{... on IssueFieldDate{id name} ... on IssueFieldSingleSelect{id name options{id name}}}} issue(number:$number){id issueFieldValues(first:50){nodes{... on IssueFieldDateValue{value field{... on IssueFieldDate{id}}} ... on IssueFieldSingleSelectValue{name field{... on IssueFieldSingleSelect{id}}}}}}}}';
/** One write per issue; each entry is { fieldId, dateValue } or { fieldId, singleSelectOptionId }. */
const SET_ISSUE_FIELDS_MUTATION = (issueId, entries) =>
  `mutation{setIssueFieldValue(input:{issueId:${JSON.stringify(issueId)}, issueFields:[${entries
    .map((e) => `{${Object.entries(e).map(([k, v]) => `${k}:${JSON.stringify(v)}`).join(', ')}}`)
    .join(', ')}]}){issue{id}}}`;

/** `<repo>#N`, `owner/repo#N` or an issue URL → { owner, repo, number }, else null. */
export function parseRef(ref) {
  const m =
    /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)\/?$/.exec(ref) ??
    /^(?:([\w.-]+)\/)?([\w.-]+)#(\d+)$/.exec(ref);
  return m ? { owner: m[1] ?? OWNER, repo: m[2], number: Number(m[3]) } : null;
}

/** Status an issue should hold, or null when the sweep must leave it alone. Never Done while open. */
export function deriveStatus({ owner, repo, state, labels, openPr }, prodRepos) {
  if (state === 'CLOSED') return owner === OWNER && prodRepos.has(repo) ? null : STATUS.done.name;
  if (openPr) return STATUS.review.name;
  if (labels.includes('in-progress')) return STATUS['in-progress'].name;
  return STATUS.todo.name;
}

const show = ({ owner, repo, number }) => `${owner === OWNER ? '' : `${owner}/`}${repo}#${number}`;
const issueUrl = ({ owner, repo, number }) => `https://github.com/${owner}/${repo}/issues/${number}`;

/** gh's trimmed stdout as { out }, or its error text as { err }. */
function ghRun(args) {
  const [cmd, ...pre] = process.env.BOARD_GH ? JSON.parse(process.env.BOARD_GH) : ['gh'];
  const r = spawnSync(cmd, [...pre, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.error || r.status !== 0 ? { err: (r.stderr || r.error?.message || '').trim() } : { out: r.stdout.trim() };
}

function gh(args) {
  const { out, err } = ghRun(args);
  if (err !== undefined) die(`gh ${args.slice(0, 2).join(' ')} failed: ${err}`);
  return out;
}

// -F sends a number as a GraphQL Int; strings stay -f, which never reads an @file.
const graphqlArgs = (query, vars) => ['api', 'graphql', '-f', `query=${query}`, ...Object.entries(vars).flatMap(([k, v]) => [typeof v === 'number' ? '-F' : '-f', `${k}=${v}`])];

function graphql(query, vars = {}) {
  return JSON.parse(gh(graphqlArgs(query, vars))).data;
}

/** graphql that throws instead of exiting: the unverified issue-fields step must never fail start. */
function graphqlOrThrow(query, vars = {}) {
  const { out, err } = ghRun(graphqlArgs(query, vars));
  if (err !== undefined) throw new Error(err || 'gh api graphql failed');
  return JSON.parse(out).data;
}

function addItem(ref) {
  return gh(['project', 'item-add', PROJECT_NUMBER, '--owner', OWNER, '--url', issueUrl(ref), '--format', 'json', '--jq', '.id']);
}

/** item-edit to `key`, then read back by node id (the items connection lags fresh adds). */
function setItemStatus(itemId, key) {
  gh(['project', 'item-edit', '--id', itemId, '--project-id', PROJECT_ID, '--field-id', STATUS_FIELD_ID, '--single-select-option-id', STATUS[key].id]);
  const got = graphql(
    'query($id:ID!){node(id:$id){... on ProjectV2Item{fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}}}}}',
    { id: itemId },
  ).node?.fieldValueByName?.name;
  if (got !== STATUS[key].name) die(`read-back of ${itemId}: expected ${STATUS[key].name}, got ${got ?? 'none'}`);
}

function cmdSet(ref, key) {
  if (key === 'done' && gh(['issue', 'view', String(ref.number), '--repo', `${ref.owner}/${ref.repo}`, '--json', 'state', '--jq', '.state']) === 'OPEN') {
    die(`${show(ref)} is open; setting Done would close it (Auto-close). Close it first.`);
  }
  setItemStatus(addItem(ref), key);
  log(`Board: ${show(ref)} -> ${STATUS[key].name}`);
}

const pad = (n) => String(n).padStart(2, '0');
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const isDate = (s) => {
  const d = new Date(`${s}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
};

/** The issue's node id and its repo's fields by name, each with its current value or null. */
function readIssueFields(ref) {
  const { repository } = graphqlOrThrow(ISSUE_FIELDS_QUERY, { owner: ref.owner, repo: ref.repo, number: ref.number });
  const current = new Map(repository.issue.issueFieldValues.nodes.filter((v) => v.field).map((v) => [v.field.id, v.value ?? v.name]));
  const fields = new Map((repository.issueFields?.nodes ?? []).filter((f) => f.id).map((f) => [f.name, { ...f, current: current.get(f.id) ?? null }]));
  return { issueId: repository.issue.id, fields };
}

/**
 * Writes, the report line and any flag the repo can't take, for start: Start date only when empty,
 * Priority and Target date only from a flag.
 */
function planFields(fields, priority, target) {
  if (!priority && !target && !['Start date', 'Priority', 'Target date'].some((n) => fields.has(n))) {
    return { writes: [], report: 'none set: the repo has no Start date, Priority or Target date issue field', missing: [] };
  }
  const writes = [];
  const report = [];
  const missing = [];
  const plan = (name, value, fromFlag, entry) => {
    const f = fields.get(name);
    if (!f) {
      if (fromFlag && value) missing.push(`${name}: the repo has no such issue field`);
      return report.push(`${name} no field`);
    }
    if (!value) return report.push(`${name} ${f.current ?? 'empty'}`);
    const set = entry(f, value);
    if (!set) {
      missing.push(`${name}: the repo's field has no ${value} option`);
      return report.push(`${name} no ${value} option`);
    }
    writes.push({ fieldId: f.id, ...set });
    report.push(`${name} ${value} (set)`);
  };
  const start = fields.get('Start date');
  plan('Start date', start && !start.current ? today() : null, false, (_, v) => ({ dateValue: v }));
  plan('Priority', priority, true, (f, v) => {
    const opt = f.options?.find((o) => o.name === v);
    return opt && { singleSelectOptionId: opt.id };
  });
  plan('Target date', target, true, (_, v) => ({ dateValue: v }));
  return { writes, report: report.join(', '), missing };
}

/**
 * Label + In Progress, then the issue fields. Bad flag values die before any gh call. The fields step
 * is unverified against the live schema, so a failing read or write only prints `not set` (rc 0);
 * a flag naming a field or option the repo lacks exits nonzero after the rest is written.
 */
function cmdStart(ref, args) {
  const priority = args.priority === undefined ? null : PRIORITIES.find((p) => p.toLowerCase() === String(args.priority).toLowerCase());
  if (priority === undefined) die(`--priority must be one of ${PRIORITIES.join('|')}`);
  const target = args.target ?? null;
  if (target !== null && !isDate(target)) die('--target must be a YYYY-MM-DD date');
  gh(['issue', 'edit', String(ref.number), '--repo', `${ref.owner}/${ref.repo}`, '--add-label', 'in-progress']);
  cmdSet(ref, 'in-progress');
  let plan;
  try {
    const { issueId, fields } = readIssueFields(ref);
    plan = planFields(fields, priority, target);
    if (plan.writes.length) graphqlOrThrow(SET_ISSUE_FIELDS_MUTATION(issueId, plan.writes));
  } catch (e) {
    return log(`Fields: ${show(ref)} not set: ${String(e.message).split('\n')[0]}`);
  }
  log(`Fields: ${show(ref)} ${plan.report}`);
  if (plan.missing.length) die(plan.missing.join('; '));
}

/** Live (topic `board`) and prod (topic `prod`) repo names, filtered locally: topic search lags. */
function repoTopics() {
  const repos = JSON.parse(gh(['repo', 'list', OWNER, '--limit', '200', '--no-archived', '--json', 'name,repositoryTopics']));
  const withTopic = (t) => repos.filter((r) => (r.repositoryTopics ?? []).some((x) => x.name === t)).map((r) => r.name);
  return { live: withTopic('board'), prod: new Set(withTopic('prod')) };
}

/** Issues of `repos` matching `filter` (GraphQL issues() args), paged: one aliased query per page round. */
function pagedIssues(repos, filter, nodeFields) {
  const found = [];
  let pending = repos.map((repo) => ({ repo, after: null }));
  while (pending.length) {
    const parts = pending.map(
      ({ repo, after }, i) =>
        `r${i}: repository(owner:${JSON.stringify(OWNER)}, name:${JSON.stringify(repo)}){issues(${filter}, first:100${after ? `, after:${JSON.stringify(after)}` : ''}){pageInfo{hasNextPage endCursor} nodes{number ${nodeFields}}}}`,
    );
    const data = graphql(`query{${parts.join(' ')}}`);
    const next = [];
    pending.forEach(({ repo }, i) => {
      const { pageInfo, nodes } = data[`r${i}`].issues;
      for (const n of nodes) found.push({ repo, node: n });
      if (pageInfo.hasNextPage) next.push({ repo, after: pageInfo.endCursor });
    });
    pending = next;
  }
  return found;
}

/** Open issues of `repos` with no item on the board. */
function missingOpenIssues(repos) {
  return pagedIssues(repos, 'states:OPEN', 'projectItems(first:50){nodes{project{id}}}')
    .filter(({ node }) => !node.projectItems.nodes.some((p) => p.project?.id === PROJECT_ID))
    .map(({ repo, node }) => ({ owner: OWNER, repo, number: node.number }));
}

/** Closed issues of `repos` still labelled `in-progress`, board item or not. */
function closedInProgress(repos) {
  return pagedIssues(repos, 'states:CLOSED, labels:["in-progress"]', '').map(({ repo, node }) => ({ owner: OWNER, repo, number: node.number }));
}

const ITEMS_QUERY = `query($cursor:String){user(login:${JSON.stringify(OWNER)}){projectV2(number:${PROJECT_NUMBER}){items(first:100, after:$cursor){pageInfo{hasNextPage endCursor} nodes{id fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}} content{__typename ... on Issue{number state repository{name owner{login}} labels(first:30){nodes{name}} closedByPullRequestsReferences(first:10, includeClosedPrs:false){nodes{state}}}}}}}}}`;

/** Every Issue item on the board, normalized. includeClosedPrs:false still returns MERGED PRs, so filter OPEN. */
function boardIssues() {
  const out = [];
  let cursor = null;
  do {
    const { pageInfo, nodes } = graphql(ITEMS_QUERY, cursor ? { cursor } : {}).user.projectV2.items;
    for (const n of nodes) {
      const c = n.content;
      if (c?.__typename !== 'Issue') continue;
      out.push({
        itemId: n.id,
        current: n.fieldValueByName?.name ?? null,
        owner: c.repository.owner.login,
        repo: c.repository.name,
        number: c.number,
        state: c.state,
        labels: c.labels.nodes.map((l) => l.name),
        openPr: c.closedByPullRequestsReferences.nodes.some((p) => p.state === 'OPEN'),
      });
    }
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (cursor);
  return out;
}

function cmdSweep(apply) {
  const { live, prod } = repoTopics();
  const missing = missingOpenIssues(live);
  // Items added now hold no status until the Item-added workflow lands them in Todo: not drift.
  const added = new Set();
  for (const ref of missing) {
    added.add(addItem(ref));
    log(`added ${show(ref)}`);
  }
  let drift = 0;
  const unlabel = (ref) => {
    drift++;
    log(`drift ${show(ref)} closed issue carries in-progress -> remove label`);
    if (apply) gh(['issue', 'edit', String(ref.number), '--repo', `${ref.owner}/${ref.repo}`, '--remove-label', 'in-progress']);
  };
  const unlabeled = new Set(); // one edit per issue, whichever pass sees it first
  for (const it of boardIssues()) {
    if (added.has(it.itemId)) continue;
    const want = deriveStatus(it, prod);
    if (want !== null && want !== it.current) {
      drift++;
      log(`drift ${show(it)} ${it.current ?? 'none'} -> ${want}`);
      if (apply) setItemStatus(it.itemId, KEY_BY_NAME[want]);
    }
    // The label means active work: a closed issue (prod repos included) must not keep it.
    if (it.state === 'CLOSED' && it.labels.includes('in-progress')) {
      unlabeled.add(issueUrl(it));
      unlabel(it);
    }
  }
  // Closed issues that were never on the board are invisible to the board query.
  for (const ref of closedInProgress(live)) if (!unlabeled.has(issueUrl(ref))) unlabel(ref);
  log(`board sweep: ${missing.length} added, ${drift} drift${drift && !apply ? ' (fix: node ~/code/claude-config/scripts/board.mjs sweep --apply)' : ''}`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, rawRef, key] = args._;
  if (cmd === 'sweep') return cmdSweep(Boolean(args.apply));
  const ref = rawRef && parseRef(rawRef);
  if (!ref) die(USAGE);
  if (cmd === 'start') return cmdStart(ref, args);
  if (cmd === 'set' && Object.hasOwn(STATUS, key)) return cmdSet(ref, key);
  die(USAGE);
}

if (isMain(import.meta.url)) main();
