// node --test scripts/test/board.test.mjs — gh is stubbed via BOARD_GH; never the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnHarness, tempDir } from './_spawn.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveStatus, parseRef, STATUS } from '../board.mjs';

const scripts = join(dirname(fileURLToPath(import.meta.url)), '..');
const board = join(scripts, 'board.mjs');

// ---- pure rules ----

test('parseRef reads repo#N, owner/repo#N and issue URLs; owner defaults to Crawford-Young', () => {
  assert.deepEqual(parseRef('claude-config#149'), { owner: 'Crawford-Young', repo: 'claude-config', number: 149 });
  assert.deepEqual(parseRef('acme/widgets#7'), { owner: 'acme', repo: 'widgets', number: 7 });
  assert.deepEqual(parseRef('https://github.com/acme/widgets/issues/12'), { owner: 'acme', repo: 'widgets', number: 12 });
  for (const bad of ['', 'claude-config', '#4', 'repo#x', 'https://github.com/a/b/pull/3', 'a/b/c#1']) {
    assert.equal(parseRef(bad), null, bad);
  }
});

const issue = (o = {}) => ({ owner: 'Crawford-Young', repo: 'app', state: 'OPEN', labels: [], openPr: false, ...o });

test('deriveStatus: closed → Done, open closing PR → Review, in-progress label → In Progress, else Todo', () => {
  const prod = new Set();
  assert.equal(deriveStatus(issue({ state: 'CLOSED', labels: ['in-progress'] }), prod), 'Done');
  assert.equal(deriveStatus(issue({ openPr: true, labels: ['in-progress'] }), prod), 'Review');
  assert.equal(deriveStatus(issue({ labels: ['bug', 'in-progress'] }), prod), 'In Progress');
  assert.equal(deriveStatus(issue({ labels: ['bug'] }), prod), 'Todo');
});

test('deriveStatus leaves closed issues in prod repos alone (the QA pass is human)', () => {
  assert.equal(deriveStatus(issue({ state: 'CLOSED' }), new Set(['app'])), null);
  // prod only names the owner's own repos
  assert.equal(deriveStatus(issue({ state: 'CLOSED', owner: 'acme' }), new Set(['app'])), 'Done');
});

test('deriveStatus never yields Done for an open issue (Auto-close would close it)', () => {
  for (const openPr of [true, false]) {
    for (const labels of [[], ['in-progress']]) {
      for (const prod of [new Set(), new Set(['app'])]) {
        assert.notEqual(deriveStatus(issue({ openPr, labels }), prod), 'Done');
      }
    }
  }
});

test('STATUS carries the five board options with their ids', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [k, [v.name, v.id]])),
    {
      todo: ['Todo', 'f75ad846'],
      'in-progress': ['In Progress', '47fc9ee4'],
      review: ['Review', '00c726f9'],
      qa: ['QA', 'dce02d7a'],
      done: ['Done', '98236657'],
    },
  );
});

// ---- CLI against a stubbed gh ----

/**
 * A node script standing in for `gh`. It logs every argv (one JSON line each) and answers from
 * the fixture: repo list, issue view/edit, item-add, item-edit (remembered for the read-back),
 * and graphql pages by kind, served in call order.
 */
function ghStub(fx) {
  const dir = tempDir('board-gh-');
  const files = { fx: join(dir, 'fx.json'), log: join(dir, 'calls.jsonl'), state: join(dir, 'state.json') };
  writeFileSync(files.fx, JSON.stringify(fx));
  writeFileSync(files.state, JSON.stringify({ pages: {}, option: null }));
  const script = join(dir, 'gh.mjs');
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const F = ${JSON.stringify(files)};
const a = process.argv.slice(2);
appendFileSync(F.log, JSON.stringify(a) + '\\n');
const fx = JSON.parse(readFileSync(F.fx, 'utf8'));
const st = JSON.parse(readFileSync(F.state, 'utf8'));
const save = () => writeFileSync(F.state, JSON.stringify(st));
const out = (v) => process.stdout.write(typeof v === 'string' ? v + '\\n' : JSON.stringify(v));
if (fx.hang) await new Promise((r) => setTimeout(r, 3000));
if (fx.fail) { process.stderr.write('gh: auth required\\n'); process.exit(1); }
const page = (kind) => { const i = st.pages[kind] ?? 0; st.pages[kind] = i + 1; save(); return fx[kind][i]; };
if (a[0] === 'repo' && a[1] === 'list') out(fx.repos);
else if (a[0] === 'issue' && a[1] === 'view') out(fx.issueState);
else if (a[0] === 'issue' && a[1] === 'edit') out('');
else if (a[0] === 'project' && a[1] === 'item-add') out(fx.addIds?.[a[a.indexOf('--url') + 1]] ?? fx.itemId ?? 'PVTI_new');
else if (a[0] === 'project' && a[1] === 'item-edit') { st.option = a[a.indexOf('--single-select-option-id') + 1]; save(); }
else if (a[0] === 'api') {
  const q = a.find((x) => x.startsWith('query=')) ?? '';
  const fieldsFail = (kind) => { if (fx.fieldsFail === kind) { process.stderr.write('GraphQL: Field ' + kind + " doesn't exist\\nsecond line\\n"); process.exit(1); } };
  if (q.includes('setIssueFieldValue')) fieldsFail('setIssueFieldValue');
  else if (q.includes('issueFields(')) fieldsFail('issueFields');
  if (q.includes('setIssueFieldValue')) out({ data: { setIssueFieldValue: { issue: { id: 'I_x' } } } });
  else if (q.includes('issueFields(')) out({ data: { repository: { issueFields: { nodes: fx.fields ?? [] }, issue: { id: 'I_node', issueFieldValues: { nodes: fx.values ?? [] } } } } });
  else if (q.includes('node(id')) {
    const name = fx.readback ?? (fx.options[st.option] ?? null);
    out({ data: { node: { fieldValueByName: name ? { name } : null } } });
  } else if (q.includes('projectV2(number')) out(page('boardPages'));
  else if (q.includes('issues(states:CLOSED')) out(fx.closedPages ? page('closedPages') : { data: Object.fromEntries([...q.matchAll(/(r\\d+):/g)].map((m) => [m[1], { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } }])) });
  else if (q.includes('issues(states')) out(page('issuePages'));
  else process.exit(2);
} else process.exit(2);
`,
  );
  return {
    env: { BOARD_GH: JSON.stringify([process.execPath, script]) },
    calls: () => (existsSync(files.log) ? readFileSync(files.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

const OPTIONS = Object.fromEntries(Object.values(STATUS).map((s) => [s.id, s.name]));
const runBoard = (args, stub) => spawnHarness(board, args, { env: stub.env });
const verb = (calls, a, b) => calls.filter((c) => c[0] === a && c[1] === b);

test('start labels the issue, adds it, sets In Progress, reads back and prints the move', () => {
  const stub = ghStub({ options: OPTIONS, itemId: 'PVTI_149' });
  const r = runBoard(['start', 'claude-config#149'], stub);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Board: claude-config#149 -> In Progress$/m);
  const calls = stub.calls();
  assert.deepEqual(verb(calls, 'issue', 'edit')[0], ['issue', 'edit', '149', '--repo', 'Crawford-Young/claude-config', '--add-label', 'in-progress']);
  const add = verb(calls, 'project', 'item-add')[0];
  assert.ok(add.includes('https://github.com/Crawford-Young/claude-config/issues/149'), add.join(' '));
  const edit = verb(calls, 'project', 'item-edit')[0];
  assert.equal(edit[edit.indexOf('--id') + 1], 'PVTI_149');
  assert.equal(edit[edit.indexOf('--single-select-option-id') + 1], STATUS['in-progress'].id);
  assert.ok(calls.some((c) => c[0] === 'api' && c.some((x) => x.includes('node(id'))), 'read back by node id');
});

// Issue fields (#396): ids are the fixture's own, so a hardcoded id would miss them.
const FIELDS = [
  { id: 'IFD_start', name: 'Start date' },
  { id: 'IFD_target', name: 'Target date' },
  { id: 'IFSS_prio', name: 'Priority', options: ['Urgent', 'High', 'Medium', 'Low'].map((name) => ({ id: `OPT_${name}`, name })) },
  { id: 'IFSS_effort', name: 'Effort', options: [{ id: 'OPT_S', name: 'S' }] },
];
const pad = (n) => String(n).padStart(2, '0');
const now = new Date();
const TODAY = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const fieldWrites = (calls) => calls.filter((c) => c[0] === 'api' && c.some((x) => x.includes('setIssueFieldValue')));
const fieldsLine = (stdout) => stdout.split(/\r?\n/).find((l) => l.startsWith('Fields: '));

test('start stamps an empty Start date with today, in one write keyed by ids from issueFields', () => {
  const stub = ghStub({ options: OPTIONS, fields: FIELDS });
  const r = runBoard(['start', 'claude-config#149'], stub);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fieldsLine(r.stdout), `Fields: claude-config#149 Start date ${TODAY} (set), Priority empty, Target date empty`);
  const calls = stub.calls();
  const read = calls.find((c) => c[0] === 'api' && c.some((x) => x.includes('issueFields(')));
  assert.ok(read.includes('owner=Crawford-Young') && read.includes('repo=claude-config') && read.includes('number=149'), read.join(' '));
  const writes = fieldWrites(calls);
  assert.equal(writes.length, 1);
  const q = writes[0].find((x) => x.startsWith('query='));
  assert.match(q, /issueId:"I_node"/);
  assert.match(q, new RegExp(`\\{fieldId:"IFD_start", dateValue:"${TODAY}"\\}`));
  assert.doesNotMatch(q, /IFD_target|IFSS_prio|IFSS_effort/);
});

test('start never overwrites a set Start date and keeps fields its flags do not name', () => {
  const values = [
    { value: '2026-11-02', field: { id: 'IFD_start' } },
    { name: 'Low', field: { id: 'IFSS_prio' } },
    { value: '2027-03-01', field: { id: 'IFD_target' } },
  ];
  const stub = ghStub({ options: OPTIONS, fields: FIELDS, values });
  const r = runBoard(['start', 'claude-config#149'], stub);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fieldsLine(r.stdout), 'Fields: claude-config#149 Start date 2026-11-02, Priority Low, Target date 2027-03-01');
  assert.equal(fieldWrites(stub.calls()).length, 0);
});

test('start --priority and --target set those fields, replacing a value already there', () => {
  const values = [{ value: '2026-11-02', field: { id: 'IFD_start' } }, { name: 'Low', field: { id: 'IFSS_prio' } }];
  const stub = ghStub({ options: OPTIONS, fields: FIELDS, values });
  const r = runBoard(['start', 'claude-config#149', '--priority', 'high', '--target', '2027-01-15'], stub);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fieldsLine(r.stdout), 'Fields: claude-config#149 Start date 2026-11-02, Priority High (set), Target date 2027-01-15 (set)');
  const writes = fieldWrites(stub.calls());
  assert.equal(writes.length, 1);
  const q = writes[0].find((x) => x.startsWith('query='));
  assert.match(q, /\{fieldId:"IFSS_prio", singleSelectOptionId:"OPT_High"\}/);
  assert.match(q, /\{fieldId:"IFD_target", dateValue:"2027-01-15"\}/);
  assert.doesNotMatch(q, /IFD_start/);
});

test('start on a repo without the issue fields still starts and says so', () => {
  const stub = ghStub({ options: OPTIONS, fields: [FIELDS[3]] });
  const r = runBoard(['start', 'strate#3'], stub);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Board: strate#3 -> In Progress$/m);
  assert.equal(fieldsLine(r.stdout), 'Fields: strate#3 none set: the repo has no Start date, Priority or Target date issue field');
  assert.equal(fieldWrites(stub.calls()).length, 0);
});

test('start with a bad --priority or --target exits nonzero before any gh call', () => {
  for (const flags of [['--priority', 'Critical'], ['--priority'], ['--target', '2027-1-15'], ['--target', '2027-02-30'], ['--target', '2027-13-01'], ['--target']]) {
    const stub = ghStub({ options: OPTIONS, fields: FIELDS });
    const r = runBoard(['start', 'claude-config#149', ...flags], stub);
    assert.notEqual(r.status, 0, flags.join(' '));
    assert.match(r.stderr, /--(priority|target)/, flags.join(' '));
    assert.deepEqual(stub.calls(), [], flags.join(' '));
  }
});

test('start --priority on a repo without that field or option starts, writes the rest, then exits nonzero', () => {
  const cases = [
    [[FIELDS[0]], `Fields: claude-config#149 Start date ${TODAY} (set), Priority no field, Target date no field`, 1],
    [[{ ...FIELDS[2], options: [{ id: 'OPT_P0', name: 'P0' }] }], 'Fields: claude-config#149 Start date no field, Priority no Urgent option, Target date no field', 0],
  ];
  for (const [fields, line, nWrites] of cases) {
    const stub = ghStub({ options: OPTIONS, fields });
    const r = runBoard(['start', 'claude-config#149', '--priority', 'Urgent'], stub);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Priority/);
    assert.match(r.stdout, /^Board: claude-config#149 -> In Progress$/m);
    assert.equal(fieldsLine(r.stdout), line);
    const calls = stub.calls();
    assert.equal(verb(calls, 'issue', 'edit').length, 1, 'labelled');
    assert.equal(verb(calls, 'project', 'item-edit').length, 1, 'In Progress');
    assert.equal(fieldWrites(calls).length, nWrites);
  }
});

test('a failing issue-fields read or write never fails start: label + In Progress, then a not-set line', () => {
  for (const fieldsFail of ['issueFields', 'setIssueFieldValue']) {
    const stub = ghStub({ options: OPTIONS, fields: FIELDS, fieldsFail });
    const r = runBoard(['start', 'claude-config#149', '--priority', 'High'], stub);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Board: claude-config#149 -> In Progress$/m);
    assert.equal(fieldsLine(r.stdout), `Fields: claude-config#149 not set: GraphQL: Field ${fieldsFail} doesn't exist`);
    const calls = stub.calls();
    assert.equal(verb(calls, 'issue', 'edit').length, 1, 'labelled');
    assert.equal(verb(calls, 'project', 'item-edit').length, 1, 'In Progress');
  }
});

test('a read-back that disagrees exits nonzero', () => {
  const stub = ghStub({ options: OPTIONS, readback: 'Todo' });
  const r = runBoard(['set', 'claude-config#149', 'review'], stub);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Todo/);
});

test('set done refuses an OPEN issue and mutates nothing', () => {
  const stub = ghStub({ options: OPTIONS, issueState: 'OPEN' });
  const r = runBoard(['set', 'strate#3', 'done'], stub);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /open/i);
  const calls = stub.calls();
  assert.equal(verb(calls, 'project', 'item-add').length, 0);
  assert.equal(verb(calls, 'project', 'item-edit').length, 0);
});

test('set done on a CLOSED issue goes through', () => {
  const stub = ghStub({ options: OPTIONS, issueState: 'CLOSED' });
  const r = runBoard(['set', 'https://github.com/Crawford-Young/strate/issues/3', 'done'], stub);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Board: strate#3 -> Done$/m);
});

test('unknown status or ref is a usage error with no gh calls', () => {
  const stub = ghStub({ options: OPTIONS });
  assert.notEqual(runBoard(['set', 'strate#3', 'shipped'], stub).status, 0);
  assert.notEqual(runBoard(['start', 'strate'], stub).status, 0);
  assert.notEqual(runBoard([], stub).status, 0);
  assert.deepEqual(stub.calls(), []);
});

// Sweep fixture: two live repos (one prod), one non-live repo; board holds a mix.
const REPOS = [
  { name: 'app', repositoryTopics: [{ name: 'board' }] },
  { name: 'shop', repositoryTopics: [{ name: 'board' }, { name: 'prod' }] },
  { name: 'old', repositoryTopics: [] },
];
const openIssue = (n, repo, onBoard) => ({
  number: n,
  projectItems: { nodes: onBoard ? [{ project: { id: 'PVT_kwHOCI55484BmvMX' } }] : [{ project: { id: 'PVT_other' } }] },
});
const ISSUE_PAGES = [
  {
    data: {
      r0: { issues: { pageInfo: { hasNextPage: true, endCursor: 'a1' }, nodes: [openIssue(1, 'app', true), openIssue(2, 'app', false)] } },
      r1: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [openIssue(5, 'shop', true)] } },
    },
  },
  { data: { r0: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [openIssue(3, 'app', false)] } } } },
];
const item = (id, status, content) => ({ id, fieldValueByName: status ? { name: status } : null, content });
const iss = (repo, number, state, { labels = [], prs = [], owner = 'Crawford-Young' } = {}) => ({
  __typename: 'Issue',
  number,
  state,
  repository: { name: repo, owner: { login: owner } },
  labels: { nodes: labels.map((name) => ({ name })) },
  closedByPullRequestsReferences: { nodes: prs.map((state) => ({ state })) },
});
const BOARD_PAGES = [
  {
    data: {
      user: {
        projectV2: {
          items: {
            pageInfo: { hasNextPage: true, endCursor: 'b1' },
            nodes: [
              item('I1', 'Todo', iss('app', 1, 'OPEN')), // in sync
              item('I4', 'Todo', iss('app', 4, 'OPEN', { labels: ['in-progress'] })), // drift → In Progress
              item('I6', 'Todo', iss('app', 6, 'OPEN', { labels: ['in-progress'], prs: ['MERGED', 'OPEN'] })), // drift → Review
              item('IX', 'Todo', { __typename: 'DraftIssue' }), // skipped
            ],
          },
        },
      },
    },
  },
  {
    data: {
      user: {
        projectV2: {
          items: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              item('I7', 'In Progress', iss('app', 7, 'CLOSED', { prs: ['MERGED'] })), // drift → Done
              item('I8', 'QA', iss('shop', 8, 'CLOSED')), // prod closed: left alone
              item('I9', null, iss('notes', 9, 'OPEN', { owner: 'acme' })), // null status → Todo
              item('I10', 'Review', iss('app', 10, 'OPEN', { labels: ['in-progress'], prs: ['MERGED'] })), // merged PR ≠ open → In Progress
              item('IP', 'Todo', { __typename: 'PullRequest' }), // skipped
            ],
          },
        },
      },
    },
  },
];
const sweepFx = (extra = {}) => ({ options: OPTIONS, repos: REPOS, issuePages: ISSUE_PAGES, boardPages: BOARD_PAGES, ...extra });
const DRIFT = [
  'drift app#4 Todo -> In Progress',
  'drift app#6 Todo -> Review',
  'drift app#7 In Progress -> Done',
  'drift acme/notes#9 none -> Todo',
  'drift app#10 Review -> In Progress',
];

test('sweep adds open live-repo issues missing from the board, across pages, even without --apply', () => {
  const stub = ghStub(sweepFx());
  const r = runBoard(['sweep'], stub);
  assert.equal(r.status, 0, r.stderr);
  const added = r.stdout.split(/\r?\n/).filter((l) => l.startsWith('added '));
  assert.deepEqual(added, ['added app#2', 'added app#3']);
  const urls = verb(stub.calls(), 'project', 'item-add').map((c) => c[c.indexOf('--url') + 1]);
  assert.deepEqual(urls, ['https://github.com/Crawford-Young/app/issues/2', 'https://github.com/Crawford-Young/app/issues/3']);
  // only live repos are read, and the second page asks only for the repo that had more
  const issueQueries = stub.calls().filter((c) => c[0] === 'api' && c.some((x) => x.includes('issues(states:OPEN')));
  assert.equal(issueQueries.length, 2);
  const [q1, q2] = issueQueries.map((c) => c.find((x) => x.startsWith('query=')));
  assert.match(q1, /"app"/);
  assert.match(q1, /"shop"/);
  assert.doesNotMatch(q1, /"old"/);
  assert.doesNotMatch(q2, /"shop"/);
  assert.match(q2, /"a1"/);
});

test('sweep reports drift (null status included, non-Issues and prod-closed skipped) and mutates no status', () => {
  const stub = ghStub(sweepFx());
  const r = runBoard(['sweep'], stub);
  assert.equal(r.status, 0, r.stderr);
  const drift = r.stdout.split(/\r?\n/).filter((l) => l.startsWith('drift '));
  assert.deepEqual(drift, DRIFT);
  assert.equal(verb(stub.calls(), 'project', 'item-edit').length, 0);
});

test('sweep --apply sets each drifted item and reads it back', () => {
  const stub = ghStub(sweepFx());
  const r = runBoard(['sweep', '--apply'], stub);
  assert.equal(r.status, 0, r.stderr);
  const edits = verb(stub.calls(), 'project', 'item-edit').map((c) => [c[c.indexOf('--id') + 1], OPTIONS[c[c.indexOf('--single-select-option-id') + 1]]]);
  assert.deepEqual(edits, [
    ['I4', 'In Progress'],
    ['I6', 'Review'],
    ['I7', 'Done'],
    ['I9', 'Todo'],
    ['I10', 'In Progress'],
  ]);
  const readbacks = stub.calls().filter((c) => c[0] === 'api' && c.some((x) => x.includes('node(id')));
  assert.equal(readbacks.length, 5);
});

test('sweep leaves items it added this run out of drift: their status is null until Item-added fires', () => {
  const page = structuredClone(BOARD_PAGES[1]);
  page.data.user.projectV2.items.nodes.push(item('I2', null, iss('app', 2, 'OPEN')));
  const stub = ghStub(sweepFx({ boardPages: [BOARD_PAGES[0], page], addIds: { 'https://github.com/Crawford-Young/app/issues/2': 'I2' } }));
  const r = runBoard(['sweep', '--apply'], stub);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^added app#2$/m);
  assert.doesNotMatch(r.stdout, /^drift app#2 /m);
  const edited = verb(stub.calls(), 'project', 'item-edit').map((c) => c[c.indexOf('--id') + 1]);
  assert.ok(!edited.includes('I2'), edited.join(' '));
});

// A closed issue must not keep `in-progress`: label drift is reported and repaired apart from Status drift.
const labelFx = () => {
  const page = structuredClone(BOARD_PAGES[1]);
  page.data.user.projectV2.items.nodes.push(
    item('I11', 'Done', iss('app', 11, 'CLOSED', { labels: ['bug', 'in-progress'] })), // status in sync, label stale
    item('I12', 'QA', iss('shop', 12, 'CLOSED', { labels: ['in-progress'] })), // prod: Status left alone, label still stale
    item('I13', 'In Progress', iss('app', 13, 'CLOSED', { labels: ['in-progress'] })), // both drift
  );
  return sweepFx({ boardPages: [BOARD_PAGES[0], page] });
};
const LABEL_DRIFT = [
  'drift app#11 closed issue carries in-progress -> remove label',
  'drift shop#12 closed issue carries in-progress -> remove label',
  'drift app#13 closed issue carries in-progress -> remove label',
];

test('sweep reports a closed issue still labelled in-progress as drift and removes nothing without --apply', () => {
  const stub = ghStub(labelFx());
  const r = runBoard(['sweep'], stub);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split(/\r?\n/).filter((l) => l.startsWith('drift '));
  for (const l of LABEL_DRIFT) assert.ok(lines.includes(l), `${l}\n${lines.join('\n')}`);
  assert.equal(lines.length, DRIFT.length + 1 + LABEL_DRIFT.length, lines.join('\n')); // + app#13's Status drift
  assert.match(r.stdout, /9 drift/);
  assert.equal(verb(stub.calls(), 'issue', 'edit').length, 0);
});

test('sweep --apply removes in-progress from closed issues, in prod repos too, and never from open ones', () => {
  const stub = ghStub(labelFx());
  const r = runBoard(['sweep', '--apply'], stub);
  assert.equal(r.status, 0, r.stderr);
  const removed = verb(stub.calls(), 'issue', 'edit').map((c) => c.slice(2));
  assert.deepEqual(removed, [
    ['11', '--repo', 'Crawford-Young/app', '--remove-label', 'in-progress'],
    ['12', '--repo', 'Crawford-Young/shop', '--remove-label', 'in-progress'],
    ['13', '--repo', 'Crawford-Young/app', '--remove-label', 'in-progress'],
  ]);
});

// Closed + labelled issues are also found by repo query, so ones off the board are not missed.
const closedIssue = (n) => ({ number: n });
const CLOSED_PAGES = [
  {
    data: {
      r0: { issues: { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [closedIssue(11), closedIssue(20)] } }, // 11 is also a board item
      r1: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [closedIssue(21)] } },
    },
  },
  { data: { r0: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [closedIssue(22)] } } } },
];
const offBoardFx = () => ({ ...labelFx(), closedPages: CLOSED_PAGES });

test('sweep reports closed in-progress issues that are off the board, once, across pages', () => {
  const stub = ghStub(offBoardFx());
  const r = runBoard(['sweep'], stub);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split(/\r?\n/).filter((l) => l.includes('closed issue carries'));
  const text = lines.join('\n');
  for (const n of ['app#20', 'shop#21', 'app#22']) assert.ok(lines.includes(`drift ${n} closed issue carries in-progress -> remove label`), text);
  assert.equal(lines.filter((l) => l.startsWith('drift app#11 ')).length, 1, text);
  assert.equal(lines.length, LABEL_DRIFT.length + 3, text);
  const closedQueries = stub.calls().filter((c) => c[0] === 'api' && c.some((x) => x.includes('issues(states:CLOSED')));
  assert.equal(closedQueries.length, 2);
  const [q1, q2] = closedQueries.map((c) => c.find((x) => x.startsWith('query=')));
  assert.match(q1, /"in-progress"/);
  assert.doesNotMatch(q1, /"old"/);
  assert.doesNotMatch(q2, /"shop"/);
  assert.match(q2, /"c1"/);
});

test('sweep --apply edits each closed in-progress issue once, board item or not', () => {
  const stub = ghStub(offBoardFx());
  const r = runBoard(['sweep', '--apply'], stub);
  assert.equal(r.status, 0, r.stderr);
  const removed = verb(stub.calls(), 'issue', 'edit').map((c) => `${c[4]}#${c[2]}`);
  assert.deepEqual(removed.sort(), ['Crawford-Young/app#11', 'Crawford-Young/app#13', 'Crawford-Young/app#20', 'Crawford-Young/app#22', 'Crawford-Young/shop#12', 'Crawford-Young/shop#21']);
});

test('sweep exits nonzero when gh fails', () => {
  const r = runBoard(['sweep'], ghStub({ fail: true }));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /auth required/);
});

test('cleanup.mjs runs the board sweep and a failure only warns on one line', () => {
  const cleanup = join(scripts, 'cleanup.mjs');
  const ok = spawnHarness(cleanup, [], { env: ghStub(sweepFx()).env });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^added app#2$/m);
  assert.match(ok.stdout, /^drift app#4 Todo -> In Progress$/m);

  const bad = spawnHarness(cleanup, [], { env: ghStub({ fail: true }).env });
  assert.equal(bad.status, 0, bad.stderr);
  const warn = bad.stdout.split(/\r?\n/).filter((l) => /board sweep/i.test(l));
  assert.equal(warn.length, 1, bad.stdout);
  assert.match(warn[0], /auth required/);
  assert.equal(bad.stderr.trim(), '');
});

test('a hung board sweep times out into the same one-line warning', () => {
  const r = spawnHarness(join(scripts, 'cleanup.mjs'), [], { env: { ...ghStub({ hang: true }).env, BOARD_SWEEP_TIMEOUT_MS: '500' } });
  assert.equal(r.status, 0, r.stderr);
  const warn = r.stdout.split(/\r?\n/).filter((l) => /board sweep/i.test(l));
  assert.equal(warn.length, 1, r.stdout);
  assert.match(warn[0], /non-fatal.*timed out/);
});

// --kill-port shares the same flag guard; it is not run here because a real port kill is not test-safe.
test('cleanup with a flag (--remove-worktree) does not sweep the board', () => {
  const stub = ghStub(sweepFx());
  const dir = tempDir('board-wt-');
  spawnHarness(join(scripts, 'cleanup.mjs'), ['--remove-worktree', join(dir, 'no-such-worktree')], { env: stub.env });
  assert.deepEqual(stub.calls(), []);
});
