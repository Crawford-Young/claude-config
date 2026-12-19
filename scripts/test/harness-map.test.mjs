// node --test scripts/test/harness-map.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkMap, consumerNotices, harnessFiles, render } from '../harness-map.mjs';
import { spawnHarness, tempDir } from './_spawn.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** A throwaway repo with one of each harness part. */
function fixture() {
  const r = tempDir('hmap-');
  for (const d of ['skills/plan', 'hooks', 'agents', 'scripts', 'workspace']) mkdirSync(join(r, d), { recursive: true });
  for (const f of ['skills/plan/SKILL.md', 'hooks/guard.mjs', 'hooks/README.md', 'agents/recon.md', 'agents/README.md', 'scripts/qa.mjs', 'scripts/x.template.html', 'workspace/CLAUDE.md'])
    writeFileSync(join(r, f), 'x');
  return r;
}
const node = (id, file, extra = {}) => ({ id, kind: 'script', label: id, file, ...extra });
const full = () => ({
  nodes: [node('a', 'skills/plan/SKILL.md'), node('b', 'hooks/guard.mjs'), node('c', 'agents/recon.md'), node('d', 'scripts/qa.mjs'), node('e', 'workspace/CLAUDE.md'), node('x', '~/.claude/settings.json', { external: true })],
  edges: [{ from: 'a', to: 'd', kind: 'invokes' }],
});

test('harnessFiles lists skills, hooks, agents, scripts and CLAUDE.md — not READMEs or templates', () => {
  assert.deepEqual(harnessFiles(fixture()), ['agents/recon.md', 'hooks/guard.mjs', 'scripts/qa.mjs', 'skills/plan/SKILL.md', 'workspace/CLAUDE.md']);
});

test('a complete map is clean; external nodes are not looked up on disk', () => {
  assert.deepEqual(checkMap(full(), fixture()), []);
});

test('an unmapped harness file is drift', () => {
  const r = fixture();
  writeFileSync(join(r, 'hooks', 'new-hook.mjs'), 'x');
  assert.deepEqual(checkMap(full(), r), ['hooks/new-hook.mjs has no node in harness-map.json']);
});

test('a node whose file is gone, a dangling edge, and a duplicate id are drift', () => {
  const m = full();
  m.nodes.push(node('gone', 'scripts/removed.mjs'), node('a', 'skills/plan/SKILL.md'));
  m.edges.push({ from: 'a', to: 'nobody', kind: 'reads' });
  const p = checkMap(m, fixture());
  assert.ok(p.includes('node gone: file scripts/removed.mjs does not exist'));
  assert.ok(p.includes('edge a → nobody: no node nobody'));
  assert.ok(p.includes('duplicate node id a'));
});

test('render inlines the map with < escaped so it cannot close the script tag', () => {
  const html = render({ nodes: [node('a', 'f', { summary: '</script>' })], edges: [] }, '<script>__DATA__</script>', 'today');
  assert.ok(!html.slice(8, -9).includes('</script>'));
  assert.equal(JSON.parse(html.slice(8, -9)).generated, 'today');
});

test('the real harness-map.json matches the real repo', () => {
  const map = JSON.parse(readFileSync(join(repoRoot, 'harness-map.json'), 'utf8'));
  assert.deepEqual(checkMap(map), []);
});

// ---- consumers: repos that vendor or parity-check a claude-config file (#281) ----

const consumer = { repo: 'acme/app', paths: ['scripts/prices.json', 'scripts/audit*.mjs'], uses: 'copies prices.json byte-for-byte', action: 'open a re-vendor issue in acme/app' };
const withConsumer = () => ({ ...full(), consumers: [consumer] });

test('a change touching a vendored file names the consumer, the file and the action', () => {
  const notices = consumerNotices(withConsumer(), ['README.md', 'scripts/prices.json']);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /acme\/app/);
  assert.match(notices[0], /scripts\/prices\.json/);
  assert.match(notices[0], /copies prices\.json byte-for-byte/);
  assert.match(notices[0], /open a re-vendor issue in acme\/app/);
});

test('a consumer glob matches within one directory only', () => {
  assert.equal(consumerNotices(withConsumer(), ['scripts/audit-lib.mjs']).length, 1);
  assert.deepEqual(consumerNotices(withConsumer(), ['scripts/auditor/x.mjs', 'scripts/audit.mjs.bak']), []);
});

test('an unrelated change is silent', () => {
  assert.deepEqual(consumerNotices(withConsumer(), ['scripts/qa.mjs', 'hooks/guard.mjs']), []);
  assert.deepEqual(consumerNotices(full(), ['scripts/prices.json']), [], 'a map with no consumers names none');
});

test('a consumer path that matches no file in the repo is drift', () => {
  const r = fixture();
  writeFileSync(join(r, 'scripts', 'prices.json'), '{}');
  writeFileSync(join(r, 'scripts', 'audit.mjs'), 'x');
  const m = withConsumer();
  m.nodes.push(node('f', 'scripts/audit.mjs'));
  assert.deepEqual(checkMap(m, r), []);
  m.consumers.push({ ...consumer, repo: 'acme/other', paths: ['scripts/gone.json'] });
  assert.deepEqual(checkMap(m, r), ['consumer acme/other: scripts/gone.json matches no file']);
});

test('the real map single-sources strate as the consumer of prices.json and audit*.mjs', () => {
  const map = JSON.parse(readFileSync(join(repoRoot, 'harness-map.json'), 'utf8'));
  for (const f of ['scripts/prices.json', 'scripts/audit.mjs', 'scripts/audit-lib.mjs']) {
    const notices = consumerNotices(map, [f]);
    assert.equal(notices.length, 1, f);
    assert.match(notices[0], /Crawford-Young\/strate/);
    assert.match(notices[0], /re-vendor issue/);
  }
});

const cli = join(repoRoot, 'scripts', 'harness-map.mjs');

/** A git repo with one commit, then a second commit writing `changed`. */
function landing(changed) {
  const r = tempDir('hmap-land-');
  const g = (...a) => execFileSync('git', ['-C', r, ...a], { encoding: 'utf8' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  mkdirSync(join(r, 'scripts'));
  writeFileSync(join(r, 'scripts', 'prices.json'), '{}\n');
  writeFileSync(join(r, 'notes.md'), 'v1\n');
  g('add', '.');
  g('commit', '-qm', 'init');
  writeFileSync(join(r, changed), 'v2\n');
  g('commit', '-qam', 'change');
  return r;
}

test('consumers --base on a fixture landing that touches prices.json prints a GitHub warning naming strate', () => {
  const r = spawnHarness(cli, ['consumers', '--base', 'HEAD~1'], { cwd: landing('scripts/prices.json'), env: { GITHUB_ACTIONS: 'true' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^::warning title=[^:]+::.*scripts\/prices\.json.*Crawford-Young\/strate.*re-vendor issue/m);
});

test('consumers --base on an unrelated landing prints nothing', () => {
  const r = spawnHarness(cli, ['consumers', '--base', 'HEAD~1'], { cwd: landing('notes.md'), env: { GITHUB_ACTIONS: 'true' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('consumers with file arguments outside Actions prints a plain NOTICE line', () => {
  const r = spawnHarness(cli, ['consumers', 'scripts/audit.mjs'], { env: { GITHUB_ACTIONS: '' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^NOTICE: .*Crawford-Young\/strate/m);
  assert.doesNotMatch(r.stdout, /::warning/);
});

test('consumers --base with an unknown ref fails loudly instead of passing silently', () => {
  const r = spawnHarness(cli, ['consumers', '--base', 'no-such-ref'], { cwd: landing('notes.md') });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no-such-ref/);
});

// Its own workflow, not a ci.yml step: ci.yml's run steps must equal qa.mjs's gates (#395),
// and a notice that diffs a pushed range is not a gate a local qa run can repeat.
test('CI runs the consumers notice against the landed range, on PRs and main pushes', () => {
  const wf = readFileSync(join(repoRoot, '.github', 'workflows', 'consumers.yml'), 'utf8');
  assert.match(wf, /node scripts\/harness-map\.mjs consumers --base "\$BASE"/);
  assert.match(wf, /pull_request/);
  assert.match(wf, /branches: \[main\]/);
});
