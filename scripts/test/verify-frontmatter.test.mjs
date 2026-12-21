import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnHarness, tempDir } from './_spawn.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CHECK = resolve(HERE, '..', 'verify-frontmatter.mjs');

const VALID = `---
name: demo-skill
description: Use when doing a thing — covers the thing and its neighbours.
---

# Demo Skill

Body text.
`;

const VALID_AGENT = `---
name: demo-agent
description: Handles one scoped task end-to-end — dispatched with a Goal/Scope block.
tools: Read, Grep, Glob
model: sonnet
---

You are a demo agent.
`;

/** A skills INDEX.md (#64) listing every given skill name by its SKILL.md path. */
function indexFor(names) {
  return `Read the path; skills are not Skill-tool invocable.\n${names.map((n) => `- ${n} → ${n}/SKILL.md`).join('\n')}\n`;
}

/** Build a throwaway skills root holding one SKILL.md with the given body, plus its INDEX.md. */
function skillsRootWith(name, contents) {
  return multiSkillsRootWith({ [name]: contents });
}

/**
 * Build a throwaway skills root holding several `<name>/SKILL.md` files at once. An INDEX.md
 * listing all of them is written too unless `index` overrides it (`null` = no INDEX.md).
 */
function multiSkillsRootWith(files, index = indexFor(Object.keys(files))) {
  const root = tempDir('skills-');
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'SKILL.md'), contents, 'utf8');
  }
  if (index !== null) writeFileSync(join(root, 'INDEX.md'), index, 'utf8');
  return root;
}

/** The same skill with `disable-model-invocation: true` — its description is not resident. */
function flagged(contents) {
  return contents.replace(/\n---\n/, '\ndisable-model-invocation: true\n---\n');
}

/** A SKILL.md whose description is exactly `bytes` long (all 'a', so no colon trap). */
function skillWithDescriptionBytes(bytes) {
  return `---\nname: demo-skill\ndescription: ${'a'.repeat(bytes)}\n---\n\n# Demo Skill\n`;
}

/** Build a throwaway agents root holding flat `<name>.md` files (the real agents/ layout). */
function agentsRootWith(files) {
  const root = tempDir('agents-');
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(root, name), contents, 'utf8');
  }
  return root;
}

/** A throwaway skills root that is known-clean, for tests that aren't exercising skills. */
function validSkillsRoot() {
  return skillsRootWith('demo-skill', VALID);
}

/** A throwaway agents root that is known-clean, for tests that aren't exercising agents. */
function validAgentsRoot() {
  return agentsRootWith({ 'demo-agent.md': VALID_AGENT });
}

/**
 * Run the checker against explicit skills and agents roots. Every call passes BOTH flags
 * explicitly — the checker falls back to the live repo's real skills/ or agents/ directory
 * for whichever flag is omitted, and a test result must never depend on that live content.
 * An explicit `workspaceRoot` is also always passed by resident-cap tests, for the same
 * reason — the checker falls back to the live repo's own workspace/CLAUDE.md files otherwise.
 * Returns { status, out }; never throws on non-zero exit.
 */
function run(skillsRoot, agentsRoot, workspaceRoot, synced = {}) {
  // The synced listing roots (#124) are always passed explicitly (nonexistent unless a test
  // supplies fixtures), so a result never depends on the default-path resolution; that is
  // covered once, against a temp home, by its own test below.
  const none = resolve(tmpdir(), 'definitely-not-a-synced-root-6153');
  const args = [
    '--skills', skillsRoot,
    '--agents', agentsRoot,
    '--synced-skills', synced.skills ?? none,
    '--synced-plugins', synced.plugins ?? none,
  ];
  if (workspaceRoot) args.push('--workspace', workspaceRoot);
  const r = spawnHarness(CHECK, args);
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** Build a throwaway workspace root with the four CLAUDE.md files the resident caps cover. */
function workspaceRootWith(files) {
  const root = tempDir('workspace-');
  for (const [rel, contents] of Object.entries(files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents, 'utf8');
  }
  return root;
}

/** A throwaway workspace root where all five CLAUDE.md files are well under every cap. */
function validWorkspaceRoot() {
  return workspaceRootWith({
    'workspace/CLAUDE.md': 'root claude md\n',
    'workspace/web/CLAUDE.md': 'web claude md\n',
    'workspace/games/CLAUDE.md': 'games claude md\n',
    'workspace/apps/CLAUDE.md': 'apps claude md\n',
    'workspace/cloud/CLAUDE.md': 'cloud claude md\n',
    'workspace/roblox/CLAUDE.md': 'roblox claude md\n',
  });
}

/** Run with fixed valid skills + agents roots, varying only the workspace root under test. */
function runWorkspaceCheck(workspaceRoot) {
  const skillsRoot = validSkillsRoot();
  const agentsRoot = validAgentsRoot();
  return run(skillsRoot, agentsRoot, workspaceRoot);
}

/** Run with a fixed valid agents root, varying only the skills root under test. */
function runSkillsCheck(skillsRoot) {
  const agentsRoot = validAgentsRoot();
  return run(skillsRoot, agentsRoot);
}

/** Run with a fixed valid skills root, varying only the agents root under test. */
function runAgentsCheck(agentsRoot) {
  const skillsRoot = validSkillsRoot();
  return run(skillsRoot, agentsRoot);
}

test('a well-formed SKILL.md passes', () => {
  const root = skillsRootWith('demo-skill', VALID);
  const { status } = runSkillsCheck(root);
  assert.equal(status, 0);
});

// The regression test for the bug this checker exists to catch. In an unquoted YAML scalar
// `: ` terminates the value, so the frontmatter fails to parse and the harness lists the skill
// with NO description — strictly more unreachable than a badly-worded one, and invisible to
// verify-relocation.mjs, which only ever reads body paragraphs.
test('a colon-space inside an unquoted description is a failure, not a pass', () => {
  const root = skillsRootWith(
    'demo-skill',
    VALID.replace('covers the thing', 'note: covers the thing'),
  );
  const { status, out } = runSkillsCheck(root);
  assert.equal(status, 1);
  assert.match(out, /colon/i);
});

test('a quoted description may contain a colon-space', () => {
  const root = skillsRootWith(
    'demo-skill',
    VALID.replace(
      'description: Use when doing a thing — covers the thing and its neighbours.',
      'description: "Use when doing a thing: covers the thing."',
    ),
  );
  const { status } = runSkillsCheck(root);
  assert.equal(status, 0);
});

test('a missing description key fails', () => {
  const root = skillsRootWith('demo-skill', VALID.split('\n').filter((l) => !l.startsWith('description:')).join('\n'));
  const { status, out } = runSkillsCheck(root);
  assert.equal(status, 1);
  assert.match(out, /description/i);
});

test('an empty description fails', () => {
  const root = skillsRootWith(
    'demo-skill',
    VALID.replace('description: Use when doing a thing — covers the thing and its neighbours.', 'description:   '),
  );
  const { status } = runSkillsCheck(root);
  assert.equal(status, 1);
});

test('frontmatter with no closing delimiter fails', () => {
  const root = skillsRootWith('demo-skill', VALID.replace(/^---\n/m, '').replace('---\n\n# Demo', '\n# Demo'));
  const { status } = runSkillsCheck(root);
  assert.equal(status, 1);
});

// Same exit contract as verify-relocation.mjs: 0 pass, 1 a real problem, 2 could not run.
// Kept distinct on purpose — a checker that cannot find its input must not look like a clean run.
test('a missing skills root exits 2, not 0 and not 1', () => {
  const { status } = runSkillsCheck(resolve(tmpdir(), 'definitely-not-a-skills-root-9271'));
  assert.equal(status, 2);
});

test('a well-formed agent .md passes', () => {
  const root = agentsRootWith({ 'demo-agent.md': VALID_AGENT });
  const { status } = runAgentsCheck(root);
  assert.equal(status, 0);
});

test('a colon-space inside an unquoted agent description is a failure, not a pass', () => {
  const root = agentsRootWith({
    'demo-agent.md': VALID_AGENT.replace('dispatched with', 'note: dispatched with'),
  });
  const { status, out } = runAgentsCheck(root);
  assert.equal(status, 1);
  assert.match(out, /colon/i);
});

// The agents/ layout is flat `<name>.md` files, not `<dir>/SKILL.md` subdirectories. An
// enumerator that still looked for SKILL.md nested a directory deep (i.e. the skills
// enumerator, re-pointed but not rewritten) would find nothing here and silently report
// "agents checked: 0" with exit 0 — a clean-looking pass that checked nothing at all. This
// is the regression test for exactly that bug class: the count must be non-zero and must
// match the number of real agent-definition files in the root.
test('a flat directory of agent .md files is actually enumerated, not silently skipped', () => {
  const root = agentsRootWith({
    'one-agent.md': VALID_AGENT,
    'two-agent.md': VALID_AGENT.replace('demo-agent', 'two-agent'),
    'three-agent.md': VALID_AGENT.replace('demo-agent', 'three-agent'),
  });
  const { status, out } = runAgentsCheck(root);
  assert.equal(status, 0);
  assert.match(out, /agents checked: 3\b/);
});

// agents/ROUTING.md is a declared exclusion (NON_AGENT_DOCS), not an inference from its
// content — it must be skipped (not counted, not failed) regardless of what it contains.
test('a file on the declared non-agent-doc exclusion list is skipped, not failed', () => {
  const root = agentsRootWith({
    'demo-agent.md': VALID_AGENT,
    'ROUTING.md': '# Model Routing\n\nSome reference table, no frontmatter at all.\n',
  });
  const { status, out } = runAgentsCheck(root);
  assert.equal(status, 0);
  assert.match(out, /agents checked: 1\b/);
});

// The critical regression this checker must never reintroduce: a real agent definition
// (not on the NON_AGENT_DOCS list) that loses its frontmatter must be counted AND fail,
// never silently excluded from the count the way "classify by whether it opens with ---"
// used to exclude it. Two agent files are used so a wrong fix that also fails to count the
// broken one can't coincidentally still show "agents checked: 1" and look plausible.
test('a real agent def that loses its frontmatter is counted and fails, not silently excluded', () => {
  const root = agentsRootWith({
    'demo-agent.md': VALID_AGENT,
    'implementer.md': VALID_AGENT.split('\n').slice(6).join('\n'), // strips the whole --- block
  });
  const { status, out } = runAgentsCheck(root);
  assert.equal(status, 1);
  assert.match(out, /agents checked: 2\b/);
  assert.match(out, /implementer\.md: no frontmatter/);
});

test('an agents root that yields zero checked files is a checker failure, not a clean pass', () => {
  const root = agentsRootWith({
    'ROUTING.md': '# Model Routing\n\nNo frontmatter here either.\n',
  });
  const { status, out } = runAgentsCheck(root);
  assert.equal(status, 2);
  assert.match(out, /agents enumerator/i);
});

test('a skills root that yields zero checked files is a checker failure, not a clean pass', () => {
  const root = tempDir('skills-');
  const { status, out } = runSkillsCheck(root);
  assert.equal(status, 2);
  assert.match(out, /skills enumerator/i);
});

test('a missing agents root exits 2, not 0 and not 1', () => {
  const { status } = runAgentsCheck(resolve(tmpdir(), 'definitely-not-an-agents-root-4471'));
  assert.equal(status, 2);
});

// --- Mirrored agent bodies (issue #372) ----------------------------------------------------
// implementer-opus.md is implementer.md at another model and effort: only the frontmatter may
// differ. Nothing held that by hand, so the gate compares the bodies after the closing ---.

const IMPL = `---
name: implementer
description: Executes one scoped task — the sonnet lane.
model: sonnet
effort: medium
---

You are an implementation agent.

## Your job

Implement the task.
`;

/** The opus mirror of IMPL — different frontmatter, same body unless `body` overrides it. */
function opusMirror(body) {
  const mirror = IMPL.replace('name: implementer', 'name: implementer-opus')
    .replace('model: sonnet', 'model: opus')
    .replace('effort: medium', 'effort: high');
  return body === undefined ? mirror : mirror.replace(/(\n---\n)[\s\S]*$/, `$1${body}`);
}

test('implementer-opus.md whose body matches implementer.md passes, frontmatter aside', () => {
  const root = agentsRootWith({ 'implementer.md': IMPL, 'implementer-opus.md': opusMirror() });
  const { status, out } = runAgentsCheck(root);
  assert.equal(status, 0, out);
});

test('implementer-opus.md whose body drifts from implementer.md fails and names both files', () => {
  const drifted = opusMirror('\nYou are an implementation agent.\n\n## Your job\n\nImplement the task carefully.\n');
  const root = agentsRootWith({ 'implementer.md': IMPL, 'implementer-opus.md': drifted });
  const { status, out } = runAgentsCheck(root);
  assert.equal(status, 1);
  assert.match(out, /implementer-opus\.md: body differs from implementer\.md/);
  assert.match(out, /Implement the task carefully\./, 'the first differing line is shown');
});

test('a body differing only in CRLF line endings is not drift', () => {
  const root = agentsRootWith({
    'implementer.md': IMPL,
    'implementer-opus.md': opusMirror().replace(/\n/g, '\r\n'),
  });
  const { status, out } = runAgentsCheck(root);
  assert.equal(status, 0, out);
});

test('implementer-opus.md without the implementer.md it mirrors fails, not a silent skip', () => {
  const root = agentsRootWith({ 'implementer-opus.md': opusMirror() });
  const { status, out } = runAgentsCheck(root);
  assert.equal(status, 1);
  assert.match(out, /implementer-opus\.md: mirrors implementer\.md, which is missing/);
});

// --- Resident-byte caps (issue #63) --------------------------------------------------------

test('a description under the per-description cap passes', () => {
  const root = skillsRootWith('demo-skill', skillWithDescriptionBytes(400));
  const { status } = runSkillsCheck(root);
  assert.equal(status, 0);
});

test('a single description over the per-description cap fails, not silently truncated', () => {
  const root = skillsRootWith('demo-skill', skillWithDescriptionBytes(600));
  const { status, out } = runSkillsCheck(root);
  assert.equal(status, 1);
  assert.match(out, /demo-skill\/SKILL\.md: description is 600 B, over the per-description cap of 512 B/);
});

test('descriptions each under the per-item cap can still blow the combined total cap', () => {
  const files = {};
  for (let i = 0; i < 4; i++) files[`skill-${i}`] = skillWithDescriptionBytes(500);
  const root = multiSkillsRootWith(files);
  const { status, out } = runSkillsCheck(root);
  assert.equal(status, 1);
  // 4 skill descriptions * 500 B + the fixed valid agent fixture's description, over the
  // 1024 B total cap, with every individual description still under the 512 B per-item cap
  // — this must be the ONLY class of failure.
  assert.match(out, /all descriptions combined: \d+ B, over the total cap of 1024 B/);
  assert.doesNotMatch(out, /over the per-description cap/);
});

// --- Skill index + disable-model-invocation (issue #64) --------------------------------------

test('flagged skills drop out of the resident description total and per-item cap', () => {
  const files = {};
  for (let i = 0; i < 4; i++) files[`skill-${i}`] = flagged(skillWithDescriptionBytes(500));
  files['big-flagged'] = flagged(skillWithDescriptionBytes(600));
  const root = multiSkillsRootWith(files);
  const { status, out } = runSkillsCheck(root);
  assert.equal(status, 0, out);
  // only the agent fixture's description is resident
  assert.match(out, /descriptions measured: 1 \(/);
});

test('a flagged skill still has to publish its description, which feeds the / menu', () => {
  const root = skillsRootWith('demo-skill', flagged(VALID.replace('covers the thing', 'note: covers the thing')));
  const { status, out } = runSkillsCheck(root);
  assert.equal(status, 1);
  assert.match(out, /colon/i);
});

test('a skills root with no INDEX.md fails — session-start would inject no skill routing at all', () => {
  const root = multiSkillsRootWith({ 'demo-skill': VALID }, null);
  const { status, out } = runSkillsCheck(root);
  assert.equal(status, 1);
  assert.match(out, /INDEX\.md: missing/);
});

test('a skill whose SKILL.md path is absent from INDEX.md fails as unroutable', () => {
  const root = multiSkillsRootWith({ 'demo-skill': VALID, 'lost-skill': VALID }, indexFor(['demo-skill']));
  const { status, out } = runSkillsCheck(root);
  assert.equal(status, 1);
  assert.match(out, /INDEX\.md: lost-skill\/SKILL\.md is not listed/);
  assert.doesNotMatch(out, /demo-skill\/SKILL\.md is not listed/);
});

test('an INDEX.md over its byte cap fails', () => {
  const root = multiSkillsRootWith({ 'demo-skill': VALID }, `${indexFor(['demo-skill'])}${'a'.repeat(1024)}\n`);
  const { status, out } = runSkillsCheck(root);
  assert.equal(status, 1);
  assert.match(out, /INDEX\.md: \d+ B, over the cap of 1024 B/);
});

test('a CLAUDE.md under its cap passes', () => {
  const root = validWorkspaceRoot();
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 0);
  assert.match(out, /workspace\/CLAUDE\.md: \d+ B \(cap 7040 B\)/);
});

test('a CLAUDE.md over its cap fails', () => {
  const root = workspaceRootWith({
    'workspace/CLAUDE.md': `${'a'.repeat(7041)}\n`,
    'workspace/web/CLAUDE.md': 'web claude md\n',
    'workspace/games/CLAUDE.md': 'games claude md\n',
    'workspace/apps/CLAUDE.md': 'apps claude md\n',
    'workspace/cloud/CLAUDE.md': 'cloud claude md\n',
    'workspace/roblox/CLAUDE.md': 'roblox claude md\n',
  });
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1);
  assert.match(out, /workspace\/CLAUDE\.md: 7042 B, over the cap of 7040 B/);
});

test('CRLF line endings are normalized before measuring, so Windows and CI agree', () => {
  // 7041 'a' + a trailing LF is two bytes over cap (7042 B, see the test above). The same
  // content saved with CRLF line endings must normalize back down to the same LF byte count,
  // not get penalized an extra byte per line for how the file happens to be checked out.
  const root = workspaceRootWith({
    'workspace/CLAUDE.md': `${'a'.repeat(7041)}\r\n`,
    'workspace/web/CLAUDE.md': 'web claude md\n',
    'workspace/games/CLAUDE.md': 'games claude md\n',
    'workspace/apps/CLAUDE.md': 'apps claude md\n',
    'workspace/cloud/CLAUDE.md': 'cloud claude md\n',
    'workspace/roblox/CLAUDE.md': 'roblox claude md\n',
  });
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1);
  assert.match(out, /workspace\/CLAUDE\.md: 7042 B, over the cap of 7040 B/);
});

test('a missing CLAUDE.md file is a failure, not a silent skip', () => {
  const root = workspaceRootWith({
    'workspace/CLAUDE.md': 'root claude md\n',
    'workspace/web/CLAUDE.md': 'web claude md\n',
    'workspace/games/CLAUDE.md': 'games claude md\n',
    'workspace/cloud/CLAUDE.md': 'cloud claude md\n',
    'workspace/roblox/CLAUDE.md': 'roblox claude md\n',
    // workspace/apps/CLAUDE.md intentionally absent
  });
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1);
  assert.match(out, /workspace\/apps\/CLAUDE\.md: expected at .*, but it does not exist/);
});

test('a new workspace/<domain>/CLAUDE.md with no CAPS entry fails, not silently uncapped', () => {
  const root = workspaceRootWith({
    'workspace/CLAUDE.md': 'root claude md\n',
    'workspace/web/CLAUDE.md': 'web claude md\n',
    'workspace/games/CLAUDE.md': 'games claude md\n',
    'workspace/apps/CLAUDE.md': 'apps claude md\n',
    'workspace/cloud/CLAUDE.md': 'cloud claude md\n',
    'workspace/roblox/CLAUDE.md': 'roblox claude md\n',
    // A brand-new domain's CLAUDE.md, never added to CAPS.claudeMd — this must be caught the
    // moment the file exists, not only once someone remembers to add a cap for it.
    'workspace/robots/CLAUDE.md': 'robots claude md\n',
  });
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1);
  assert.match(
    out,
    /workspace\/robots\/CLAUDE\.md: found on disk with no cap in CAPS\.claudeMd — add a cap for workspace\/robots\/CLAUDE\.md/,
  );
});

test('the live repo itself passes every resident-byte cap with its real skills, agents and CLAUDE.md files', () => {
  const none = resolve(tmpdir(), 'definitely-not-a-synced-root-6153');
  const r = spawnHarness(CHECK, ['--synced-skills', none, '--synced-plugins', none]);
  assert.equal(r.status, 0);
  assert.match(`${r.stdout}${r.stderr}`, /resident bytes are within cap/);
});

// --- Synced listing bytes (issue #124) — report only, never a cap or a failure ---------------

/** A third-party SKILL.md with a verbatim frontmatter `description:` line (quotes included). */
function syncedSkill(descriptionLine, extra = '') {
  return `---\nname: s\n${descriptionLine}\n${extra}---\n\n# S\n`;
}

/** Fixture mirroring both real layouts: skills/synced/<bucket>/<skill>/ and plugins/synced/<bucket>/<plugin>~g2/skills/<skill>/. */
function syncedFixture() {
  const skills = tempDir('synced-skills-');
  const plugins = tempDir('synced-plugins-');
  const put = (root, rel, contents) => {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents, 'utf8');
  };
  put(skills, 'bucket-1/alpha/SKILL.md', syncedSkill('description: aaaaa')); // 5 B
  put(skills, 'bucket-1/beta/SKILL.md', syncedSkill('description: "bbbbbbb"')); // quoted: 7 B
  put(skills, 'bucket-1/gamma/SKILL.md', syncedSkill('description: gggggggggg', 'disable-model-invocation: true\n')); // flagged: skipped
  put(skills, 'bucket-1/alpha/references/notes.md', syncedSkill('description: ignored ignored')); // not SKILL.md
  put(skills, '.bucket-meta/hidden/SKILL.md', syncedSkill('description: hidden')); // dot-dir: skipped
  put(plugins, 'bucket-2/plug~g2/skills/delta/SKILL.md', syncedSkill("description: 'ddd'")); // quoted: 3 B
  put(plugins, 'bucket-2/plug~g2/skills/eps/SKILL.md', syncedSkill('description: éé')); // 4 B UTF-8
  put(plugins, 'bucket-2/plug~g2/agents/helper.md', syncedSkill('description: ignored ignored')); // not SKILL.md
  put(plugins, 'bucket-2/plug~g2/skills/broken/SKILL.md', 'no frontmatter at all\n'); // malformed: never fails the run
  return { skills, plugins };
}

test('synced skills and plugin skills report description bytes, exit stays 0', () => {
  const synced = syncedFixture();
  const skillsRoot = validSkillsRoot();
  const agentsRoot = validAgentsRoot();
  const { status, out } = run(skillsRoot, agentsRoot, undefined, synced);
  assert.equal(status, 0, out);
  assert.match(out, /synced skills \(.*\): 2 descriptions, 12 B/);
  assert.match(out, /synced plugins \(.*\): 2 descriptions, 7 B/);
  assert.match(out, /synced listing total: 19 B \(report only, no cap\)/);
});

test('without the synced flags, the roots default to <home>/.claude/{skills,plugins}/synced', () => {
  const home = tempDir('synced-home-');
  const skillsRoot = validSkillsRoot();
  const agentsRoot = validAgentsRoot();
  const put = (rel, contents) => {
    const file = join(home, '.claude', rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents, 'utf8');
  };
  put('skills/synced/bucket/alpha/SKILL.md', syncedSkill('description: aaaaa'));
  put('plugins/synced/bucket/plug~g2/skills/delta/SKILL.md', syncedSkill('description: "ddd"'));
  const r = spawnHarness(CHECK, ['--skills', skillsRoot, '--agents', agentsRoot], { home });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 0, out);
  assert.match(out, /synced skills \(.*\): 1 descriptions, 5 B/);
  assert.match(out, /synced plugins \(.*\): 1 descriptions, 3 B/);
  assert.match(out, /synced listing total: 8 B/);
});

test('a missing synced dir prints not present and exit stays 0', () => {
  const skillsRoot = validSkillsRoot();
  const agentsRoot = validAgentsRoot();
  const { status, out } = run(skillsRoot, agentsRoot);
  assert.equal(status, 0, out);
  assert.match(out, /synced skills \(.*\): not present/);
  assert.match(out, /synced plugins \(.*\): not present/);
  assert.match(out, /synced listing total: 0 B \(report only, no cap\)/);
});

// Rules (#345): rules/ is junctioned to ~/.claude/rules, which loads in every project; a rule
// without paths: frontmatter would be resident in every session with no cap.
test('a rule scoped with paths: frontmatter passes and is reported as on-demand', () => {
  const root = validWorkspaceRoot();
  mkdirSync(join(root, 'rules'), { recursive: true });
  writeFileSync(join(root, 'rules', 'traps.md'), '---\npaths:\n  - "**/*.test.tsx"\n---\nbody\n', 'utf8');
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 0, out);
  assert.match(out, /rules\/traps\.md: \d+ B \(on demand/);
});

test('a scoped rule with an @-import fails: the import loads at session start in every repo', () => {
  const root = validWorkspaceRoot();
  mkdirSync(join(root, 'rules'), { recursive: true });
  writeFileSync(join(root, 'rules', 'eager.md'), '---\npaths:\n  - "**/*.test.tsx"\n---\nintro\n\n@~/code/docs/x.md\n', 'utf8');
  writeFileSync(join(root, 'rules', 'lazy.md'), '---\npaths:\n  - "**/*.ts"\n---\nRead `~/code/docs/x.md`; mail a@b.c\n', 'utf8');
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1, out);
  assert.match(out, /rules\/eager\.md: @-import/);
  assert.doesNotMatch(out, /rules\/lazy\.md: @-import/);
});

test('a scoped rule with an inline or list-item @-import fails; one inside code passes', () => {
  const root = validWorkspaceRoot();
  mkdirSync(join(root, 'rules'), { recursive: true });
  const rule = (body) => `---\npaths:\n  - "**/*.ts"\n---\n${body}\n`;
  writeFileSync(join(root, 'rules', 'inline.md'), rule('See @~/code/docs/x.md for traps.'), 'utf8');
  writeFileSync(join(root, 'rules', 'item.md'), rule('- @docs/x.md'), 'utf8');
  writeFileSync(join(root, 'rules', 'code.md'), rule('Use `@types/node`.\n```ts\n@Component()\n@~/x.md\n```'), 'utf8');
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1, out);
  assert.match(out, /rules\/inline\.md: @-import/);
  assert.match(out, /rules\/item\.md: @-import/);
  assert.doesNotMatch(out, /rules\/code\.md: @-import/);
  assert.match(out, /--- RULES \(2\) — BLOCKER ---/);
});

test('a rule with no paths: frontmatter fails as uncapped resident context', () => {
  const root = validWorkspaceRoot();
  mkdirSync(join(root, 'rules'), { recursive: true });
  writeFileSync(join(root, 'rules', 'always.md'), 'no frontmatter, loads every session\n', 'utf8');
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1, out);
  assert.match(out, /rules\/always\.md: no paths:/);
  assert.match(out, /--- RULES \(1\) — BLOCKER ---/);
  assert.doesNotMatch(out, /RESIDENT BYTE CAP EXCEEDED/, 'a rules problem is not a byte-cap problem');
});

test('a rule whose frontmatter has other keys but no paths: fails', () => {
  const root = validWorkspaceRoot();
  mkdirSync(join(root, 'rules'), { recursive: true });
  writeFileSync(join(root, 'rules', 'named.md'), '---\nname: x\n---\nbody\n', 'utf8');
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1, out);
  assert.match(out, /rules\/named\.md: no paths:/);
});

test('a rule with an empty paths: fails, inline or as a bare key', () => {
  const root = validWorkspaceRoot();
  mkdirSync(join(root, 'rules'), { recursive: true });
  writeFileSync(join(root, 'rules', 'bare.md'), '---\npaths:\n---\nbody\n', 'utf8');
  writeFileSync(join(root, 'rules', 'inline.md'), '---\npaths: []\nname: x\n---\nbody\n', 'utf8');
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1, out);
  assert.match(out, /rules\/bare\.md: no paths:/);
  assert.match(out, /rules\/inline\.md: no paths:/);
  assert.match(out, /--- RULES \(2\)/);
});

test('a rule whose paths: holds only a YAML comment fails', () => {
  const root = validWorkspaceRoot();
  mkdirSync(join(root, 'rules'), { recursive: true });
  writeFileSync(join(root, 'rules', 'todo.md'), '---\npaths: # todo\n---\nbody\n', 'utf8');
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1, out);
  assert.match(out, /rules\/todo\.md: no paths:/);
});

test('valid YAML lists pass: unindented items, a blank line or a comment before an item', () => {
  const root = validWorkspaceRoot();
  mkdirSync(join(root, 'rules'), { recursive: true });
  writeFileSync(join(root, 'rules', 'flush.md'), '---\npaths:\n- "**/*.ts"\n---\nbody\n', 'utf8');
  writeFileSync(join(root, 'rules', 'gap.md'), '---\npaths:\n\n  # tests\n  - "**/*.ts"\n---\nbody\n', 'utf8');
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 0, out);
});

test('a rule with an inline paths: value passes', () => {
  const root = validWorkspaceRoot();
  mkdirSync(join(root, 'rules'), { recursive: true });
  writeFileSync(join(root, 'rules', 'one.md'), '---\npaths: "**/*.ts"\n---\nbody\n', 'utf8');
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 0, out);
});

test('nested rules are checked and reported by their path under rules/', () => {
  const root = validWorkspaceRoot();
  mkdirSync(join(root, 'rules', 'web'), { recursive: true });
  writeFileSync(join(root, 'rules', 'web', 'ok.md'), '---\npaths:\n  - "**/*.tsx"\n---\nbody\n', 'utf8');
  writeFileSync(join(root, 'rules', 'web', 'bad.md'), 'body\n', 'utf8');
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1, out);
  assert.match(out, /rules\/web\/ok\.md: \d+ B \(on demand/);
  assert.match(out, /rules\/web\/bad\.md: no paths:/);
  assert.doesNotMatch(out, /rules\/web\/ok\.md: no paths:/);
});

// Resident caps for agent files, agents/ROUTING.md and rules (#387).
const agentPadded = (bytes) => {
  const base = VALID_AGENT;
  return base + 'a'.repeat(bytes - Buffer.byteLength(base, 'utf8') - 1) + '\n';
};

test('an agent file over its cap fails, naming the file and its bytes', () => {
  const agentsRoot = agentsRootWith({ 'implementer.md': agentPadded(5633) });
  const { status, out } = run(validSkillsRoot(), agentsRoot, validWorkspaceRoot());
  assert.equal(status, 1, out);
  assert.match(out, /agents\/implementer\.md: 5633 B, over the cap of 5632 B/);
});

test('an agent file at its cap passes', () => {
  const agentsRoot = agentsRootWith({ 'implementer.md': agentPadded(5632) });
  const { status, out } = run(validSkillsRoot(), agentsRoot, validWorkspaceRoot());
  assert.equal(status, 0, out);
});

test('an agent with no table entry falls under the default agent cap', () => {
  const agentsRoot = agentsRootWith({ 'newbie.md': agentPadded(7169) });
  const { status, out } = run(validSkillsRoot(), agentsRoot, validWorkspaceRoot());
  assert.equal(status, 1, out);
  assert.match(out, /agents\/newbie\.md: 7169 B, over the cap of 7168 B/);
});

test('agents/ROUTING.md over its cap fails', () => {
  const agentsRoot = agentsRootWith({ 'demo-agent.md': VALID_AGENT, 'ROUTING.md': 'r'.repeat(10241) });
  const { status, out } = run(validSkillsRoot(), agentsRoot, validWorkspaceRoot());
  assert.equal(status, 1, out);
  assert.match(out, /agents\/ROUTING\.md: 10241 B, over the cap of 10240 B/);
});

test('a rule over its cap fails, naming the file and its bytes', () => {
  const root = validWorkspaceRoot();
  mkdirSync(join(root, 'rules'), { recursive: true });
  const head = '---\npaths:\n  - "**/*.ts"\n---\n';
  writeFileSync(join(root, 'rules', 'testing-traps.md'), head + 'a'.repeat(257 - head.length), 'utf8');
  const { status, out } = runWorkspaceCheck(root);
  assert.equal(status, 1, out);
  assert.match(out, /rules\/testing-traps\.md: 257 B, over the cap of 256 B/);
});

test('--over-cap prints a JSON list of over-cap files and exits 0', () => {
  const agentsRoot = agentsRootWith({ 'implementer.md': agentPadded(5700) });
  const none = resolve(tmpdir(), 'definitely-not-a-synced-root-6153');
  const r = spawnHarness(CHECK, ['--over-cap', '--skills', validSkillsRoot(), '--agents', agentsRoot, '--workspace', validWorkspaceRoot(), '--synced-skills', none, '--synced-plugins', none]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [{ rel: 'agents/implementer.md', bytes: 5700, cap: 5632 }]);
});
