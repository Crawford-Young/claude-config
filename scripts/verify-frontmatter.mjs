#!/usr/bin/env node
/**
 * verify-frontmatter.mjs — every SKILL.md and agent definition publishes usable frontmatter.
 *
 * Why this exists, and why it is separate from verify-relocation.mjs:
 * a skill whose frontmatter fails to parse is listed by its H1 with NO description at all,
 * which is the most unreachable a skill can be. The relocation gate cannot see this class —
 * it compares body paragraphs and never reads frontmatter — so a skill can be completely
 * unroutable with that gate fully green. (2026-07-28 description-audit, issue #3: a `: `
 * written into a description silently unpublished a skill; it was caught by luck.)
 *
 * Agent definitions in agents/ carry the same failure mode and the same fix, but a
 * structurally different layout: skills are `<dir>/SKILL.md`, agents are flat `<name>.md`
 * files directly in the root. The two roots are checked with separate enumerators below —
 * re-pointing the skills enumerator at a flat directory would silently find zero files and
 * report a clean "0 checked" pass, which is exactly the kind of unroutable-but-green result
 * this checker exists to prevent. See the zero-count assertion after both roots are checked.
 *
 * agents/ROUTING.md is a routing reference doc, never loaded by Claude Code as a subagent
 * type, and it carries no frontmatter. It is excluded via the declared NON_AGENT_DOCS list
 * below, NOT by inferring "no frontmatter opener means not an agent def" from the file's own
 * content. That inference was tried and reverted (2026-09-04): it made the classifier and the
 * validator the same test, so a real agent def that lost its frontmatter block (e.g. a bad
 * edit) was silently excluded from the count instead of failing — worse than the bug this
 * checker exists to catch, and verified by reproduction (stripping implementer.md's
 * frontmatter dropped "agents checked" from 7 to 6 with a silent PASS). Every `.md` file not
 * on NON_AGENT_DOCS is now always counted and always required to publish valid frontmatter,
 * exactly like SKILL.md.
 *
 * Exit contract, deliberately identical to verify-relocation.mjs:
 *   0  every checked file publishes cleanly
 *   1  the checker ran and found a real problem
 *   2  the checker could not run (bad/missing root, or a root's enumerator found zero files
 *      to check — the latter is its own class of "could not run": a structurally broken
 *      enumerator must never look like a clean sweep)
 *
 * Resident-byte caps (issue #63): past the frontmatter-publishes check above, this script
 * also enforces that resident context — the bytes every session loads before doing any work —
 * cannot silently re-bloat. Three caps, reusing the same enumerators and parser as the
 * publishes-check above rather than a second YAML reader:
 *   - a per-description byte cap (every skill + agent description individually)
 *   - a total byte cap across all skill + agent descriptions combined
 *   - a byte cap per CLAUDE.md file
 * All three are set at today's measured value (2026-10-08), rounded UP to the next 256 B so
 * the cap itself never flickers red on an unrelated single-byte change. Later issues (#64,
 * #65, #66) lower these in one place — see CAPS below. Bytes are
 * measured as UTF-8 bytes with CRLF normalized to LF first, so Windows and CI agree.
 *
 * Skill index (issue #64): a skill flagged `disable-model-invocation: true` keeps its
 * description out of context (it only feeds the `/` menu), so it drops out of both description
 * caps. Routing to it moves to skills/INDEX.md, which session-start.mjs injects every session —
 * so INDEX.md is resident instead, under its own cap, and every skill must be listed in it by its
 * `<name>/SKILL.md` path. A flagged skill missing from the index is reachable only by `/name`,
 * the same unroutable-but-green class the frontmatter check above exists for.
 *
 * Mirrored agent bodies (issue #372): implementer-opus.md must keep implementer.md's body —
 * see MIRRORED_AGENTS.
 *
 * Synced listing (issue #124): description bytes of synced claude.ai skills and plugin skills
 * under ~/.claude are printed for visibility only — third-party files, so no cap and no failure.
 */

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const DEFAULT_SKILLS = resolve(REPO_ROOT, 'skills');
const DEFAULT_AGENTS = resolve(REPO_ROOT, 'agents');
const DEFAULT_WORKSPACE = REPO_ROOT;
const DEFAULT_SYNCED_SKILLS = join(homedir(), '.claude', 'skills', 'synced');
const DEFAULT_SYNCED_PLUGINS = join(homedir(), '.claude', 'plugins', 'synced');

const argv = process.argv.slice(2);
const skillsIdx = argv.indexOf('--skills');
const SKILLS_ROOT = skillsIdx === -1 ? DEFAULT_SKILLS : resolve(argv[skillsIdx + 1] ?? '');
const agentsIdx = argv.indexOf('--agents');
const AGENTS_ROOT = agentsIdx === -1 ? DEFAULT_AGENTS : resolve(argv[agentsIdx + 1] ?? '');
const workspaceIdx = argv.indexOf('--workspace');
const WORKSPACE_ROOT = workspaceIdx === -1 ? DEFAULT_WORKSPACE : resolve(argv[workspaceIdx + 1] ?? '');
const syncedSkillsIdx = argv.indexOf('--synced-skills');
const SYNCED_SKILLS_ROOT =
  syncedSkillsIdx === -1 ? DEFAULT_SYNCED_SKILLS : resolve(argv[syncedSkillsIdx + 1] ?? '');
const syncedPluginsIdx = argv.indexOf('--synced-plugins');
const SYNCED_PLUGINS_ROOT =
  syncedPluginsIdx === -1 ? DEFAULT_SYNCED_PLUGINS : resolve(argv[syncedPluginsIdx + 1] ?? '');

for (const [label, root] of [
  ['skills', SKILLS_ROOT],
  ['agents', AGENTS_ROOT],
]) {
  if (!root || !existsSync(root) || !statSync(root).isDirectory()) {
    console.error(`ABORT: no ${label} directory at ${root}`);
    process.exit(2);
  }
}

/**
 * Every cap in ONE obvious place — see file header. `perDescriptionBytes` and
 * `totalDescriptionBytes` are rounded-up-to-256 versions of the measured resident max (233 B,
 * agents/reviewer.md) and resident sum (905 B across 6 agents, #401; held one step above the exact figure so it never flickers — all 14 skills are flagged,
 * 2026-10-08, #64). `skillIndexBytes` is the ≤1 KB budget for skills/INDEX.md.
 * `claudeMd` keys are repo-relative paths under WORKSPACE_ROOT; values are each file's
 * measured byte count rounded up to the next 256 B, re-measured after the #65 chain trim.
 */
const CAPS = {
  perDescriptionBytes: 512,
  totalDescriptionBytes: 1024,
  skillIndexBytes: 1024,
  claudeMd: {
    'workspace/CLAUDE.md': 7040,
    'workspace/web/CLAUDE.md': 6400,
    'workspace/games/CLAUDE.md': 7168,
    'workspace/roblox/CLAUDE.md': 3328,
    'workspace/apps/CLAUDE.md': 2304,
    'workspace/cloud/CLAUDE.md': 2560,
  },
  // #387: every other file loaded each session or each dispatch. Keys are `agents/<name>` (under
  // the agents root) or `rules/<name>` (under the workspace root); each is its size after the
  // #371/#376/#383 cuts, rounded up to the next 128/256 B. Files with no entry fall to the default.
  files: {
    'agents/ROUTING.md': 10240,
    'agents/implementer-opus.md': 5632,
    'agents/implementer.md': 5632,
    'agents/recon.md': 3840,
    'agents/reviewer.md': 5120,
    'agents/tester.md': 3840,
    'agents/unit.md': 7168,
    'rules/dependencies.md': 1280,
    'rules/testing-traps.md': 256,
  },
  defaultAgentBytes: 7168,
  defaultRuleBytes: 1280,
};

/** UTF-8 byte length of a string, CRLF normalized to LF first so Windows checkouts and CI agree. */
function byteLength(str) {
  return Buffer.byteLength(str.replace(/\r\n/g, '\n'), 'utf8');
}

const REQUIRED = ['name', 'description'];
/** Values opening with these are quoted or block scalars — YAML parses the colon fine. */
const SAFE_OPENERS = ["'", '"', '|', '>'];

/**
 * Declared, auditable exclusion list for the agents root: files that are not agent
 * definitions Claude Code loads as a subagent type, so they are never expected to carry
 * frontmatter at all. Adding to this list is a visible diff line, not an inferred property
 * of a file's content — see the file-header comment for why that distinction matters.
 */
const NON_AGENT_DOCS = ['ROUTING.md'];

/**
 * Mirrored agent bodies (#372): `[mirror, source]` pairs whose bodies (everything after the
 * closing ---) must match byte for byte, CRLF aside — only model and effort differ. Checked
 * when the mirror exists; a mirror whose source is gone fails rather than skipping.
 */
const MIRRORED_AGENTS = [['implementer-opus.md', 'implementer.md']];

/** Enumerate `<dir>/SKILL.md` for every subdirectory of root that has one. */
function enumerateSkills(root) {
  const entries = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(root, entry.name, 'SKILL.md');
    if (!existsSync(file)) continue;
    entries.push({ file, rel: `${entry.name}/SKILL.md` });
  }
  return entries;
}

/** Enumerate flat `<name>.md` files directly in root — the agents/ layout — minus NON_AGENT_DOCS. */
function enumerateAgents(root) {
  const entries = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    if (NON_AGENT_DOCS.includes(entry.name)) continue;
    entries.push({ file: join(root, entry.name), rel: entry.name });
  }
  return entries;
}

/** Parse a file's frontmatter into `{ fields }` (key -> trimmed raw value), or `{ problem }` if it has none. */
function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/);

  if (lines[0]?.trim() !== '---') {
    return { problem: 'no frontmatter — the file must open with a --- delimiter' };
  }

  const close = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (close === -1) {
    return { problem: 'frontmatter is never closed — no second --- delimiter' };
  }

  const fields = new Map();
  for (const line of lines.slice(1, close)) {
    const m = /^([A-Za-z_][\w-]*):(.*)$/.exec(line);
    if (m) fields.set(m[1], m[2].trim());
  }
  return { fields };
}

/**
 * Check one root's frontmatter. Every entry passed in is always counted and always required
 * to open with `---` and publish valid REQUIRED keys — there is no content-based skip here;
 * exclusion happens once, up front, in the enumerator (NON_AGENT_DOCS), never inside the
 * validator itself.
 */
function checkRoot(entries) {
  const problems = [];
  const descriptions = [];
  let checked = 0;

  for (const { file, rel } of entries) {
    checked++;
    const parsed = parseFrontmatter(readFileSync(file, 'utf8'));
    if (parsed.problem) {
      problems.push(`${rel}: ${parsed.problem}`);
      continue;
    }
    const { fields } = parsed;

    for (const key of REQUIRED) {
      if (!fields.has(key)) {
        problems.push(`${rel}: missing required frontmatter key "${key}"`);
        continue;
      }
      const value = fields.get(key);
      if (value === '') {
        problems.push(`${rel}: "${key}" is empty`);
        continue;
      }
      if (SAFE_OPENERS.includes(value[0])) continue;
      if (/:(\s|$)/.test(value)) {
        problems.push(
          `${rel}: "${key}" contains an unquoted colon, which truncates the value and unpublishes the skill — use an em-dash, or quote the whole value`,
        );
      }
    }

    const resident = fields.get('disable-model-invocation') !== 'true';
    if (resident && fields.has('description') && fields.get('description') !== '') {
      descriptions.push({ rel, bytes: byteLength(fields.get('description')) });
    }
  }

  return { checked, problems, descriptions };
}

/** A file's body after its closing --- delimiter, CRLF normalized; null when it has no frontmatter. */
function bodyOf(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') return null;
  const close = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  return close === -1 ? null : lines.slice(close + 1).join('\n');
}

/** MIRRORED_AGENTS pairs in `root`: each present mirror's body must equal its source's. */
function checkMirroredAgents(root) {
  const problems = [];
  for (const [mirror, source] of MIRRORED_AGENTS) {
    const mirrorFile = join(root, mirror);
    if (!existsSync(mirrorFile)) continue;
    const sourceFile = join(root, source);
    if (!existsSync(sourceFile)) {
      problems.push(`${mirror}: mirrors ${source}, which is missing`);
      continue;
    }
    const a = bodyOf(readFileSync(sourceFile, 'utf8'));
    const b = bodyOf(readFileSync(mirrorFile, 'utf8'));
    // A missing frontmatter block is already reported by checkRoot.
    if (a === null || b === null || a === b) continue;
    const al = a.split('\n');
    const bl = b.split('\n');
    const at = al.findIndex((l, i) => l !== bl[i]);
    const line = at === -1 ? al.length : at;
    problems.push(
      `${mirror}: body differs from ${source} at body line ${line + 1} — ${source}: ${JSON.stringify(al[line] ?? '<end>')}, ${mirror}: ${JSON.stringify(bl[line] ?? '<end>')}; edit both bodies together`,
    );
  }
  return problems;
}

/**
 * Resident-byte checks for the parsed descriptions of BOTH roots combined, per CAPS. Takes
 * already-parsed `{ rel, bytes }` entries (not a filesystem root) so it reuses the same
 * parser as checkRoot instead of re-reading files.
 */
function checkDescriptionCaps(descriptions) {
  const problems = [];
  for (const { rel, bytes } of descriptions) {
    if (bytes > CAPS.perDescriptionBytes) {
      problems.push(
        `${rel}: description is ${bytes} B, over the per-description cap of ${CAPS.perDescriptionBytes} B`,
      );
    }
  }
  const total = descriptions.reduce((sum, d) => sum + d.bytes, 0);
  if (total > CAPS.totalDescriptionBytes) {
    problems.push(
      `all descriptions combined: ${total} B, over the total cap of ${CAPS.totalDescriptionBytes} B`,
    );
  }
  return { problems, total };
}

/**
 * skills/INDEX.md (#64): must exist, stay under CAPS.skillIndexBytes, and name every skill's
 * `<name>/SKILL.md` path — session-start.mjs injects it as the only routing to flagged skills.
 */
function checkSkillIndex(skillsRoot, skillEntries) {
  const file = join(skillsRoot, 'INDEX.md');
  if (!existsSync(file)) {
    return { problems: [`INDEX.md: missing at ${file} — session-start would inject no skill routing`], bytes: 0 };
  }
  const text = readFileSync(file, 'utf8');
  const bytes = byteLength(text);
  const problems = [];
  if (bytes > CAPS.skillIndexBytes) {
    problems.push(`INDEX.md: ${bytes} B, over the cap of ${CAPS.skillIndexBytes} B`);
  }
  for (const { rel } of skillEntries) {
    if (!text.includes(rel)) problems.push(`INDEX.md: ${rel} is not listed — the skill is unroutable`);
  }
  return { problems, bytes };
}

/**
 * Recursively find every file named exactly `name` under `base`. Noise directories
 * (node_modules, dotdirs) are skipped; depth is capped, as a cheap guard against an accidental symlink loop.
 */
function findFilesNamed(base, name) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 8) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        walk(p, depth + 1);
      } else if (entry.isFile() && entry.name === name) {
        found.push(p);
      }
    }
  };
  walk(base, 0);
  return found;
}

/**
 * Recursively find every `CLAUDE.md` under `<workspaceRoot>/workspace`, so a new domain's
 * CLAUDE.md is caught the moment it exists — not only once someone remembers to add it to
 * CAPS.claudeMd. Returns paths relative to workspaceRoot (matching the CAPS.claudeMd key
 * shape, e.g. `workspace/web/CLAUDE.md`), sorted for deterministic output. Noise directories
 */
function findAllClaudeMdFiles(workspaceRoot) {
  const base = join(workspaceRoot, 'workspace');
  const found = findFilesNamed(base, 'CLAUDE.md');
  return found
    .map((file) => file.slice(workspaceRoot.length + 1).replace(/\\/g, '/'))
    .sort();
}

/**
 * Byte cap per CLAUDE.md file, read relative to `workspaceRoot`. Checks BOTH directions: every
 * CAPS.claudeMd entry must exist on disk (unchanged from before), AND every CLAUDE.md actually
 * found on disk under workspace/ must have a CAPS.claudeMd entry — a new domain's CLAUDE.md
 * must never be resident context the gate silently never measures.
 */
function checkClaudeMdCaps(workspaceRoot) {
  const problems = [];
  const sizes = [];
  const onDisk = new Set(findAllClaudeMdFiles(workspaceRoot));

  for (const [rel, cap] of Object.entries(CAPS.claudeMd)) {
    const file = join(workspaceRoot, rel);
    if (!existsSync(file)) {
      problems.push(`${rel}: expected at ${file}, but it does not exist`);
      continue;
    }
    const bytes = byteLength(readFileSync(file, 'utf8'));
    sizes.push({ rel, bytes, cap });
    if (bytes > cap) {
      problems.push(`${rel}: ${bytes} B, over the cap of ${cap} B`);
    }
  }

  for (const rel of onDisk) {
    if (!(rel in CAPS.claudeMd)) {
      problems.push(`${rel}: found on disk with no cap in CAPS.claudeMd — add a cap for ${rel}`);
    }
  }

  return { problems, sizes };
}

/**
 * Byte caps (#387) for agents/*.md (incl. ROUTING.md) and rules/**.md, per CAPS.files with the
 * CAPS.default* fallbacks. Returns { problems, over } — `over` is every file past its cap.
 */
function checkResidentFileCaps(agentsRoot, workspaceRoot) {
  const problems = [];
  const over = [];
  const measure = (dir, prefix, fallback) => {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return;
    const names = readdirSync(dir, { recursive: true }).map(String).filter((n) => n.endsWith('.md'));
    for (const name of names.sort()) {
      const rel = `${prefix}/${name.replace(/\\/g, '/')}`;
      const cap = CAPS.files[rel] ?? fallback;
      const bytes = byteLength(readFileSync(join(dir, name), 'utf8'));
      if (bytes > cap) {
        over.push({ rel, bytes, cap });
        problems.push(`${rel}: ${bytes} B, over the cap of ${cap} B`);
      }
    }
  };
  measure(agentsRoot, 'agents', CAPS.defaultAgentBytes);
  measure(join(workspaceRoot, 'rules'), 'rules', CAPS.defaultRuleBytes);
  return { problems, over };
}

/** Every CLAUDE.md past its cap, as { rel, bytes, cap } (the session-start report). */
function claudeMdOver(workspaceRoot) {
  return checkClaudeMdCaps(workspaceRoot).sizes.filter((s) => s.bytes > s.cap);
}

/**
 * Whether a rule's body holds an @-import: `@path` at line start or after whitespace (an email
 * has neither), outside fenced blocks and code spans, which Claude Code does not expand.
 */
function hasImport(text) {
  const lines = text.split(/\r?\n/);
  const close = lines[0]?.trim() === '---' ? lines.findIndex((l, i) => i > 0 && l.trim() === '---') : -1;
  const body = lines.slice(close + 1).join('\n')
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '')
    .replace(/`[^`\n]*`/g, '');
  return /(^|\s)@[^\s@]/.test(body);
}

/** The globs a rule's `paths:` names, inline (`paths: "a"`, `paths: [a, b]`) or as a `- a` list. */
function rulePaths(text) {
  const lines = text.split(/\r?\n/);
  const close = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  const at = lines.slice(1, close).findIndex((l) => /^paths:/.test(l)) + 1;
  if (at === 0) return [];
  // A YAML comment is no value: `paths: # todo` is null, and the rule would load everywhere.
  const uncomment = (s) => s.replace(/(^|\s)#.*$/, '').trim();
  const inline = uncomment(lines[at].slice('paths:'.length)).replace(/^\[(.*)\]$/, '$1');
  const items = inline ? inline.split(',') : [];
  for (const l of lines.slice(at + 1, close)) {
    if (uncomment(l) === '') continue;
    const m = /^\s*-\s*(.*)$/.exec(l);
    if (!m) break;
    items.push(uncomment(m[1]));
  }
  return items.map((s) => s.trim().replace(/^(["'])(.*)\1$/, '$2')).filter(Boolean);
}

/**
 * Rules (#345): <root>/rules is junctioned to ~/.claude/rules, which loads in every project. A
 * rule with a non-empty `paths:` loads only on a matching file read, so it is on demand; one
 * without would be resident in every session with no cap, so it fails, as does an @-import
 * (loaded at start regardless of paths:). Absent dir = no rules.
 */
function checkRules(workspaceRoot) {
  const root = join(workspaceRoot, 'rules');
  if (!existsSync(root) || !statSync(root).isDirectory()) return { problems: [], sizes: [] };
  const problems = [];
  const sizes = [];
  const names = readdirSync(root, { recursive: true }).map(String).filter((n) => n.endsWith('.md'));
  for (const name of names.sort()) {
    const rel = `rules/${name.replace(/\\/g, '/')}`;
    const text = readFileSync(join(root, name), 'utf8');
    const parsed = parseFrontmatter(text);
    if (parsed.problem || rulePaths(text).length === 0) {
      problems.push(`${rel}: no paths: frontmatter — it would load in every session, uncapped; scope it with paths: or move it into a capped CLAUDE.md`);
    }
    // An @-import in a rule is expanded at session start whatever its paths: scope, so the
    // imported file is resident in every repo. Point at it with a Read instead.
    if (hasImport(text)) {
      problems.push(`${rel}: @-import — it loads at session start in every repo despite paths:; replace it with a "Read <path>" pointer`);
    }
    sizes.push({ rel, bytes: byteLength(text) });
  }
  return { problems, sizes };
}

/**
 * Synced claude.ai skills and plugin skills (#124): third-party files that still sit in the
 * skill listing, so their description bytes are reported — never capped, never a problem.
 * Recursively finds every file named exactly `SKILL.md` (nested layouts differ: bucket/skill/ vs
 * bucket/plugin~g2/skills/skill/), via findFilesNamed. Returns null when the root is absent;
 * unparseable files are ignored.
 */
function measureSyncedRoot(root) {
  if (!existsSync(root) || !statSync(root).isDirectory()) return null;
  const files = findFilesNamed(root, 'SKILL.md');

  let count = 0;
  let bytes = 0;
  for (const file of files) {
    let parsed;
    try {
      parsed = parseFrontmatter(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (parsed.problem || parsed.fields.get('disable-model-invocation') === 'true') continue;
    const description = (parsed.fields.get('description') ?? '').replace(/^(["'])(.*)\1$/, '$2');
    if (description === '') continue;
    count++;
    bytes += byteLength(description);
  }
  return { count, bytes };
}

if (argv.includes('--over-cap')) {
  // session-start.mjs (#387): just the over-cap capped files as JSON; the full gate stays below.
  const over = [...claudeMdOver(WORKSPACE_ROOT), ...checkResidentFileCaps(AGENTS_ROOT, WORKSPACE_ROOT).over];
  console.log(JSON.stringify(over));
  process.exit(0);
}

const skillEntries = enumerateSkills(SKILLS_ROOT);
const skillsResult = checkRoot(skillEntries);
const agentsResult = checkRoot(enumerateAgents(AGENTS_ROOT));

console.log(`skills checked: ${skillsResult.checked}`);
console.log(`agents checked: ${agentsResult.checked}`);

// Both roots are always fully checked before any decision is made, and every real problem
// from both roots is always printed in this one run — an operator should never have to fix
// one root, re-run CI, and only then discover the other root also had a problem.
const problems = [...skillsResult.problems, ...agentsResult.problems];
if (problems.length > 0) {
  console.error(`\n--- UNPUBLISHABLE FRONTMATTER (${problems.length}) — BLOCKER ---`);
  for (const p of problems) console.error(`  ${p}`);
}

const zeroCountRoots = [];
if (skillsResult.checked === 0) zeroCountRoots.push(['skills', SKILLS_ROOT]);
if (agentsResult.checked === 0) zeroCountRoots.push(['agents', AGENTS_ROOT]);

if (zeroCountRoots.length > 0) {
  for (const [label, root] of zeroCountRoots) {
    console.error(
      `ABORT: 0 files were frontmatter-checked by the ${label} enumerator at ${root} — this means the ${label} enumerator is broken for this root's layout, not that the root is clean.`,
    );
  }
  process.exit(2);
}

// Resident-byte caps (issue #63) — run regardless of the publishes-check result above, so one
// run always surfaces every class of problem rather than making an operator fix frontmatter,
// re-run, and only then discover a byte cap is also blown.
const allDescriptions = [...skillsResult.descriptions, ...agentsResult.descriptions];
const descriptionCapResult = checkDescriptionCaps(allDescriptions);
const claudeMdCapResult = checkClaudeMdCaps(WORKSPACE_ROOT);
const skillIndexResult = checkSkillIndex(SKILLS_ROOT, skillEntries);

console.log(`descriptions measured: ${allDescriptions.length} (${descriptionCapResult.total} B total)`);
console.log(`skills/INDEX.md: ${skillIndexResult.bytes} B (cap ${CAPS.skillIndexBytes} B)`);
for (const { rel, bytes, cap } of claudeMdCapResult.sizes) {
  console.log(`${rel}: ${bytes} B (cap ${cap} B)`);
}
const rulesResult = checkRules(WORKSPACE_ROOT);
for (const { rel, bytes } of rulesResult.sizes) {
  console.log(`${rel}: ${bytes} B (on demand, paths-scoped)`);
}

let syncedTotal = 0;
for (const [label, root] of [
  ['synced skills', SYNCED_SKILLS_ROOT],
  ['synced plugins', SYNCED_PLUGINS_ROOT],
]) {
  const measured = measureSyncedRoot(root);
  if (measured === null) {
    console.log(`${label} (${root}): not present`);
    continue;
  }
  syncedTotal += measured.bytes;
  console.log(`${label} (${root}): ${measured.count} descriptions, ${measured.bytes} B`);
}
console.log(`synced listing total: ${syncedTotal} B (report only, no cap)`);

const residentProblems = [
  ...descriptionCapResult.problems,
  ...skillIndexResult.problems,
  ...claudeMdCapResult.problems,
  ...checkResidentFileCaps(AGENTS_ROOT, WORKSPACE_ROOT).problems,
];
if (residentProblems.length > 0) {
  console.error(`\n--- RESIDENT BYTE CAP EXCEEDED (${residentProblems.length}) — BLOCKER ---`);
  for (const p of residentProblems) console.error(`  ${p}`);
}
if (rulesResult.problems.length > 0) {
  console.error(`\n--- RULES (${rulesResult.problems.length}) — BLOCKER ---`);
  for (const p of rulesResult.problems) console.error(`  ${p}`);
}
const mirrorProblems = checkMirroredAgents(AGENTS_ROOT);
if (mirrorProblems.length > 0) {
  console.error(`\n--- MIRRORED AGENT BODIES DIFFER (${mirrorProblems.length}) — BLOCKER ---`);
  for (const p of mirrorProblems) console.error(`  ${p}`);
}

const allProblems = [...problems, ...residentProblems, ...rulesResult.problems, ...mirrorProblems];
if (allProblems.length > 0) {
  console.error(`\nFAIL: ${allProblems.length} problem(s).`);
  process.exit(1);
}

console.log(
  'PASS: every SKILL.md and agent definition publishes a name and description, and resident bytes are within cap.',
);
