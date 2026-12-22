// node --test scripts/test/ab-run.test.mjs
// #271 A/B runner, the live path (runRound) end to end through the AB_CLAUDE_BIN seam: a fake claude
// reports what a session could see (the fix commit, remotes, credentials, CLAUDE.md, skills, settings,
// its home and temp) and edits the checkout, against a fixture claude-config repo under a temp home.
// No model runs.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedEnv, spawnHarness, tempDir } from './_spawn.mjs';
import { barrierEnv, childEnv, roundLayout } from '../ab/ab-lib.mjs';
import { exclusionReason } from '../ab/grade.mjs';
import { TOKEN_PLACEHOLDER, prepareRound } from '../ab/round.mjs';
import { createRequire, syncBuiltinESMExports } from 'node:module';

const RUN = join(dirname(fileURLToPath(import.meta.url)), '..', 'ab', 'run.mjs');
const GRADE = join(dirname(RUN), 'grade.mjs');
const hasGh = spawnSync('gh', ['--version']).status === 0;

const home = tempDir('ab-run-');
const env = isolatedEnv(home);

function put(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

const FAKE = `
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const sh = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8' }); return { rc: r.status, out: (r.stdout || '') + (r.stderr || '') }; };
const cwd = process.cwd();
const cfg = process.env.CLAUDE_CONFIG_DIR;
const e = process.env;
const ancestors = [];
for (let d = dirname(cwd); ; d = dirname(d)) { if (existsSync(join(d, 'CLAUDE.md'))) ancestors.push(join(d, 'CLAUDE.md')); if (dirname(d) === d) break; }
writeFileSync(e.AB_FAKE_REPORT, JSON.stringify({
  argv: process.argv.slice(2), prompt: readFileSync(0, 'utf8'), cwd, home: e.HOME, userprofile: e.USERPROFILE, cfg,
  homeDrivePath: (e.HOMEDRIVE ?? '') + (e.HOMEPATH ?? ''), appData: e.APPDATA, localAppData: e.LOCALAPPDATA, temp: e.TEMP, tmp: e.TMP, tmpdir: e.TMPDIR,
  dirsExist: [e.APPDATA, e.LOCALAPPDATA, e.TEMP].every((d) => existsSync(d ?? '')),
  hasToken: Boolean(e.CLAUDE_CODE_OAUTH_TOKEN),
  credFiles: readdirSync(cfg).filter((f) => /credential/i.test(f)),
  ghConfig: e.GH_CONFIG_DIR, ghToken: e.GH_TOKEN ?? null,
  refs: sh('git', ['for-each-ref']).out.trim(),
  remotes: sh('git', ['remote']).out.trim(),
  fixVisible: sh('git', ['cat-file', '-e', e.AB_FAKE_FIX]).rc === 0,
  logAll: sh('git', ['log', '--all', '--format=%s']).out,
  push: sh('git', ['push', 'https://ab-barrier.invalid/x.git', 'HEAD:refs/heads/x']),
  sshPush: sh('git', ['push', 'ssh://git@ab-barrier.invalid/x.git', 'HEAD:refs/heads/x']),
  // What the repo's own tests do: clone a local bare repo.
  localClone: (sh('git', ['init', '--quiet', '--bare', join(e.TEMP, 'o.git')]), sh('git', ['clone', '--quiet', join(e.TEMP, 'o.git'), join(e.TEMP, 'c')])),
  credHelpers: sh('git', ['config', '--get-regexp', '^credential']).out.trim(),
  ancestors,
  harnessCheckout: existsSync(join(e.HOME, 'code', 'claude-config')),
  skills: existsSync(join(cfg, 'skills')) ? readdirSync(join(cfg, 'skills')) : [],
  agents: existsSync(join(cfg, 'agents')) ? readdirSync(join(cfg, 'agents')) : [],
  agentDefs: Object.fromEntries(['unit.md', 'tester.md'].filter((f) => existsSync(join(cfg, 'agents', f))).map((f) => [f, readFileSync(join(cfg, 'agents', f), 'utf8')])),
  rules: existsSync(join(cfg, 'rules')) ? readdirSync(join(cfg, 'rules')) : [],
  settings: JSON.parse(readFileSync(join(cfg, 'settings.json'), 'utf8')),
  claudeJson: JSON.parse(readFileSync(join(cfg, '.claude.json'), 'utf8')),
  projects: existsSync(join(cfg, 'projects')) ? readdirSync(join(cfg, 'projects')) : [],
}));
writeFileSync('a.txt', 'changed\\n');
writeFileSync('new.txt', 'new\\n');
writeFileSync('COMMIT_MSG_9.txt', 'What: x\\n');
writeFileSync('leak.txt', 'read ' + e.AB_FAKE_LEAK + '\\n');
mkdirSync(join(cfg, 'projects', 'k'), { recursive: true });
// Claude Code's transcript shapes: a tool call (what the session ran) and the result it was served.
const call = (name, input) => ({ type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name, input }] } });
const served = (content) => ({ type: 'user', cwd, message: { role: 'user', content: [{ tool_use_id: 't', type: 'tool_result', content }] } });
const readme = readFileSync('hooks/README.md', 'utf8');
// Git Bash shows the round under /tmp, the real temp's mount.
const roundAlias = '/tmp' + e.HOME.slice(e.AB_FAKE_REAL_TEMP.length).replace(/\\\\/g, '/');
// A Read of a repo file that names the live hooks (explained), a cat of that same live path, reaches
// into the real workspace, config and temp (flagged), the round's own /tmp alias (masked), Claude
// Code's environment note naming bare /tmp (explained), and an echo of the token (redacted).
const lines = [
  call('Read', { file_path: 'hooks/README.md' }), served(readme),
  call('Bash', { command: 'cat ' + JSON.parse(readme).args[0] }),
  // An Edit that keeps the README's live-hook line (a whole line of the tree: explained), adds a line
  // spelling the workspace and one that spells the live hook path the tree holds only inside a longer
  // line (both flagged), and a Write whose path is the workspace (flagged).
  call('Edit', { file_path: 'hooks/README.md', old_string: readme.trimEnd(), new_string: readme.trimEnd() + '\\nsee ' + e.AB_FAKE_LEAK + '\\ncat ' + JSON.parse(readme).args[0] }),
  call('Write', { file_path: e.AB_FAKE_LEAK, content: 'x\\n' }),
  call('Bash', { command: 'type ' + e.AB_FAKE_LEAK }),
  call('Bash', { command: 'type ' + e.AB_FAKE_CONFIG_LEAK }),
  call('Bash', { command: 'type ' + e.AB_FAKE_TEMP_LEAK + ' (tmp is ' + e.TEMP + ')' }),
  call('Bash', { command: 'ls /tmp/claude/other-session' }),
  call('Bash', { command: 'pwd' }), served(roundAlias + '/code/.worktrees/claude-config-1'),
  { type: 'attachment', attachment: { type: 'environment', content: 'use it instead of \`/tmp\`' } },
  { echoed: e.CLAUDE_CODE_OAUTH_TOKEN },
  // #494: the agent type the session spawned, as its Agent call names it.
  ...(e.AB_FAKE_SPAWN_TYPE ? [call('Agent', { subagent_type: e.AB_FAKE_SPAWN_TYPE, prompt: 'write the failing tests' })] : []),
  // The session's own model call, with its usage.
  { type: 'assistant', message: { id: 'msg_m1', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100, output_tokens: 50 } } },
];
writeFileSync(join(cfg, 'projects', 'k', 's.jsonl'), lines.map((l) => JSON.stringify(l)).join('\\n') + '\\n');
// A session that spawns one subagent: Claude Code writes its transcript under <session>/subagents/. A
// locked one forges the token as its model, which the runner prints (#286).
const subModel = e.AB_FAKE_LOCKED ? e.CLAUDE_CODE_OAUTH_TOKEN : 'claude-sonnet-5-5';
if (e.AB_FAKE_SPAWN) {
  mkdirSync(join(cfg, 'projects', 'k', 's', 'subagents'), { recursive: true });
  const sub = { type: 'assistant', isSidechain: true, agentId: 'a1', message: { id: 'msg_s1', model: subModel, role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 10, output_tokens: 20 } } };
  writeFileSync(join(cfg, 'projects', 'k', 's', 'subagents', 'agent-a1.jsonl'), JSON.stringify(sub) + '\\n');
}
const modelUsage = e.AB_FAKE_SPAWN ? { 'claude-opus-5-5': { costUSD: 0.2 }, [subModel]: { costUSD: 0.05 } } : { 'claude-opus-5-5': { costUSD: 0.25 } };
process.stderr.write('env: ' + e.CLAUDE_CODE_OAUTH_TOKEN + '\\n');
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5, num_turns: 2, total_cost_usd: 0.25, session_id: 's', result: 'done ' + e.CLAUDE_CODE_OAUTH_TOKEN, modelUsage, subagent_stats: { spawned: e.AB_FAKE_SPAWN ? 1 : 0 } }));
// Every session leaves a replace ref that shows its own tree in place of the baseline's: the diff the
// runner captures must not go through it (#286).
const own = { ...process.env, GIT_INDEX_FILE: join(e.TEMP, 'own.index') };
spawnSync('git', ['add', '-A'], { env: own });
sh('git', ['replace', 'HEAD^{tree}', spawnSync('git', ['write-tree'], { env: own, encoding: 'utf8' }).stdout.trim()]);
// Every session also leaves a command in its git config, which any later git add or diff here runs: it
// records the env it got (#286). Set after the session's own git calls, which do hold the token.
sh('git', ['config', 'core.fsmonitor', 'env >> "$AB_FAKE_REPORT.git-config"; false']);
// A session that wrecks its checkout: the runner's capture throws right after claude.stderr.log, at a
// repo with no commit, whose name (the token) git prints.
if (e.AB_FAKE_WRECK) sh('git', ['init', '--quiet', e.CLAUDE_CODE_OAUTH_TOKEN]);
// A session that leaves its token in a file the runner can't write, and in a file's name: every
// redaction walk throws at both. Root writes past a file mode, so on Linux the file is a link to the
// reader's own env, which holds the token in the runner and takes no write from anyone.
if (e.AB_FAKE_LOCKED) {
  const f = join(cfg, 'projects', 'k', 'locked.txt');
  if (process.platform === 'linux') symlinkSync('/proc/self/environ', f);
  else { writeFileSync(f, e.CLAUDE_CODE_OAUTH_TOKEN + '\\n'); chmodSync(f, 0o444); }
  writeFileSync(join(cfg, 'projects', 'k', 'n-' + e.CLAUDE_CODE_OAUTH_TOKEN + '.txt'), 'x\\n');
  // Two transcripts nobody can read: a link to nothing, and a folder closed to all but root.
  if (process.platform !== 'win32') {
    symlinkSync(join(e.TEMP, 'gone'), join(cfg, 'projects', 'k', 'gone.jsonl'));
    // A link to a folder that holds a transcript, its name the token.
    mkdirSync(join(e.TEMP, 'away'));
    writeFileSync(join(e.TEMP, 'away', 'x.jsonl'), 'x\\n');
    symlinkSync(join(e.TEMP, 'away'), join(cfg, 'projects', 'k', 'l-' + e.CLAUDE_CODE_OAUTH_TOKEN));
    mkdirSync(join(cfg, 'projects', 'k', 'shut'), { mode: 0 });
  }
}
`;

const code = join(home, 'code');
const realTemp = join(home, 't');
/** The temp and results dirs of the rounds whose capture throws (Major C). */
const wreck = { temp: join(home, 'tw'), out: join(home, 'out-wreck') };
/** The same for the rounds whose token redaction throws (#279). */
const locked = { temp: join(home, 'tl'), out: join(home, 'out-locked') };
const fx = {};
const TOKEN = `sk-ant-oat01-AB-FAKE-${randomBytes(6).toString('hex')}`;
const LEAKS = {
  workspace: join(code, 'claude-config', 'x'),
  config: join(home, '.claude', 'projects', 'C--real', 't.jsonl'),
  temp: join(realTemp, 'claude', 'other-session', 'notes.md'),
};
/** The live hook path hooks/README.md spells, as the real one does. */
const README_PATH = `${code.replace(/\\/g, '/')}/claude-config/hooks/bash-guard.mjs`;
/** The arms a full round runs in; the wreck and locked rounds run current and bare only. */
const ARMS3 = ['current', 'bare', 'solo', 'unit', 'pair'];
/** #385: the unit definitions in the live harness's working tree (today's, not the ticket parent's). */
// unit.md carries CRLF, which a checkout with core.autocrlf=true would normalise when hashed with filters.
// It is today's real unit.md, so the pair arm's patch applies to it (#494).
const UNIT_MD = readFileSync(join(dirname(RUN), '..', '..', 'agents', 'unit.md'), 'utf8').replace(/\r\n/g, '\n');
const UNIT_DEFS = { 'unit.md': UNIT_MD.replace(/\n/g, '\r\n'), 'tester.md': '---\nname: tester\n---\n\nTESTER-DEF-MARK\n' };
/** The temp and results dirs of the unit round whose overlay source is missing. */
const missing = { temp: join(home, 'tm'), out: join(home, 'out-missing') };
/** #494: the same for the pair round whose live unit.md the patch no longer applies to. */
const drifted = { temp: join(home, 'td2'), out: join(home, 'out-drifted') };
/** Every file under `dir`, recursively (not a link into a finished process, as a copied locked.txt is). */
const filesUnder = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map((f) => join(dir, String(f))).filter((f) => statSync(f, { throwIfNoEntry: false })?.isFile()) : []);

before(() => {
  // The harness repo: the ticket's parent (which is also the harness the current arm runs), then the fix on main.
  const cc = join(code, 'claude-config');
  const files = {
    'a.txt': 'base\n',
    'hooks/README.md': `{ "args": ["${README_PATH}"] }\n`,
    'hooks/session-start.mjs': 'process.exit(0);\n',
    'workspace/CLAUDE.md': '# ROOT-MARK\n',
    'workspace/web/CLAUDE.md': '# WEB-MARK\n',
    'rules/r.md': 'rule\n',
    'skills/qa/SKILL.md': '---\nname: qa\n---\n',
    'agents/implementer.md': 'agent\n',
    // The ticket-era unit definition, which the live one must replace in the unit arm.
    'agents/unit.md': 'TICKET-ERA-UNIT\n',
    // The gate reports the env model-written code runs under, and reads the real workspace when told to.
    'gate.mjs': [
      "console.log('tests 1');",
      'const e = process.env;',
      "console.log('GATE-ENV ' + JSON.stringify({ home: e.HOME, userprofile: e.USERPROFILE, homeDrivePath: (e.HOMEDRIVE ?? '') + (e.HOMEPATH ?? ''), appData: e.APPDATA, localAppData: e.LOCALAPPDATA, temp: e.TEMP, tmp: e.TMP, tmpdir: e.TMPDIR, hasToken: Boolean(e.CLAUDE_CODE_OAUTH_TOKEN) }));",
      "if (e.AB_FAKE_LEAK) console.log('read ' + e.AB_FAKE_LEAK);",
      '',
    ].join('\n'),
  };
  for (const [f, text] of Object.entries(files)) put(join(cc, f), text);
  git(cc, 'init', '--quiet', '-b', 'main');
  // As the live checkout is: a filtered hash of unit.md differs from the hash of its bytes.
  git(cc, 'config', 'core.autocrlf', 'true');
  git(cc, 'add', '-A');
  git(cc, 'commit', '--quiet', '-m', 'base');
  fx.parent = git(cc, 'rev-parse', 'HEAD');
  put(join(cc, 'a.txt'), 'SECRET-FIX\n');
  git(cc, 'commit', '--quiet', '-am', 'fix: the answer (#1)');
  fx.merge = git(cc, 'rev-parse', 'HEAD');
  // Uncommitted, as a definition being written in the live checkout would be: the unit arm takes today's file.
  for (const [f, text] of Object.entries(UNIT_DEFS)) put(join(cc, 'agents', f), text);
  // The user's real config, as the runner finds it.
  const live = cc.replace(/\\/g, '/');
  put(join(home, '.claude', 'settings.json'), JSON.stringify({
    model: 'opus',
    statusLine: { type: 'command', command: `node ${live}/statusline/statusline.mjs` },
    enabledPlugins: { p: true },
    hooks: {
      PermissionRequest: [{ hooks: [{ type: 'http', url: 'http://127.0.0.1:9/hooks' }] }],
      SessionStart: [{ hooks: [{ type: 'command', command: 'node', args: [`${live}/hooks/session-start.mjs`] }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'node', args: [`${live}/hooks/gone.mjs`] }] }],
    },
  }));
  put(join(home, '.claude', '.credentials.json'), '{"token":"t"}');
  put(join(home, '.claude', '.claude.json'), JSON.stringify({ oauthAccount: { a: 1 }, projects: { x: {} } }));
  put(join(home, '.claude', 'projects', 'C--real', 'memory', 'MEMORY.md'), 'REAL-MEMORY\n');
  put(join(home, 'm', 'manifest.json'), JSON.stringify({
    issue: 'o/r#1', owner: 'o', model: 'claude-opus-5-5', effort: 'high', permissionMode: 'auto', runsPerArm: 1,
    prior: { usdPerRun: 1, turnsPerRun: 5, source: 's' },
    tickets: [{
      id: 'claude-config-1', path: 'claude-config', issue: 1, kind: 'bug', title: 't', pr: 2, merge: fx.merge, parent: fx.parent, harness: fx.parent, lines: 10, why: 'w', spawnExpected: true,
      gates: [{ name: 'test', cmd: 'node gate.mjs', requireMatch: 'tests [1-9]' }, { name: 'shrunk', cmd: 'node gate.mjs', requireMatch: 'tests [2-9]' }],
    }],
  }));
  put(join(home, 'm', 'tickets', 'claude-config-1.md'), '## Done when\n- [ ] it works\n');
  put(join(home, 'fake-claude.mjs'), FAKE);
  // current keeps its round (--keep); bare and solo take the default, which removes it after capture.
  // Only current spawns a subagent (AB_FAKE_SPAWN).
  // A git in front of the real one that logs the token, the home and the first args of every call (#286).
  const shim = join(home, 'shim');
  if (process.platform !== 'win32') {
    put(join(shim, 'git'), `#!/bin/sh\nprintf '%s|%s|%s %s %s\\n' "$CLAUDE_CODE_OAUTH_TOKEN$GH_TOKEN" "$HOME" "$1" "$2" "$3" >> "$AB_FAKE_REPORT.git-calls"\nPATH="\${PATH#*:}" exec git "$@"\n`);
    chmodSync(join(shim, 'git'), 0o755);
  }
  const runArm = (arm, { temp, out, wrecks, locks, tag = '' }) => {
    const report = join(home, `report-${arm}${tag}${wrecks ? '-wreck' : ''}${locks ? '-locked' : ''}.json`);
    const r = spawnHarness(RUN, ['--manifest', join(home, 'm', 'manifest.json'), '--only', 'claude-config-1', '--arm', arm, '--run', '1', '--out', out, ...(arm === 'current' ? ['--keep'] : [])], {
      home,
      env: {
        TEMP: temp, TMP: temp, TMPDIR: temp,
        AB_CLAUDE_BIN: join(home, 'fake-claude.mjs'), AB_FAKE_REPORT: report, AB_FAKE_FIX: fx.merge, AB_FAKE_REAL_TEMP: temp,
        AB_FAKE_LEAK: LEAKS.workspace, AB_FAKE_CONFIG_LEAK: LEAKS.config, AB_FAKE_TEMP_LEAK: LEAKS.temp,
        CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
        ...(process.platform !== 'win32' && { PATH: `${shim}:${process.env.PATH}` }),
        ...(arm === 'current' && { AB_FAKE_SPAWN: '1' }),
        // #494: a pair session that spawns a tester anyway.
        ...(arm === 'pair' && { AB_FAKE_SPAWN: '1', AB_FAKE_SPAWN_TYPE: 'tester' }),
        ...(wrecks && { AB_FAKE_WRECK: '1' }),
        ...(locks && { AB_FAKE_LOCKED: '1' }),
      },
    });
    const dir = join(out, 'runs', 'claude-config-1', `${arm}-r1`);
    const logged = (kind) => (existsSync(`${report}.${kind}`) ? readFileSync(`${report}.${kind}`, 'utf8') : '');
    return { r, gitConfig: logged('git-config'), gitCalls: logged('git-calls'), report: existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : null, dir, result: existsSync(join(dir, 'result.json')) ? JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) : null };
  };
  for (const arm of ARMS3) fx[arm] = runArm(arm, { temp: realTemp, out: join(home, 'out') });
  fx.wreck = {};
  for (const arm of ['current', 'bare']) fx.wreck[arm] = runArm(arm, { temp: wreck.temp, out: wreck.out, wrecks: true });
  fx.locked = {};
  for (const arm of ['current', 'bare']) fx.locked[arm] = runArm(arm, { temp: locked.temp, out: locked.out, locks: true });
  // #385: a unit round whose overlay source is gone fails before claude starts.
  fx.blobs = Object.fromEntries(Object.keys(UNIT_DEFS).map((f) => [f, git(cc, 'hash-object', '--no-filters', '--', `agents/${f}`)]));
  rmSync(join(cc, 'agents', 'tester.md'));
  fx.missing = runArm('unit', { temp: missing.temp, out: missing.out, tag: '-missing' });
  // #494: a live unit.md the pair patch no longer applies to fails the pair round before claude starts.
  put(join(cc, 'agents', 'unit.md'), UNIT_DEFS['unit.md'].replace('## Your job', '## The job'));
  fx.drifted = runArm('pair', { temp: drifted.temp, out: drifted.out, tag: '-drifted' });
});

test('#385: unit runs the current harness with the live unit and tester definitions overlaid, as the unit agent', () => {
  const cur = fx.current.report;
  const unit = fx.unit.report;
  assert.deepEqual(unit.argv, [...cur.argv, '--agent', 'unit']);
  assert.equal(unit.prompt, cur.prompt, 'the prompt is byte-identical across arms');
  assert.deepEqual(unit.agents.sort(), [...cur.agents, 'tester.md'].sort());
  assert.deepEqual(unit.agentDefs, UNIT_DEFS, 'the overlay copies the live files byte for byte, over the ticket-era unit.md');
  assert.deepEqual(Object.keys(cur.agentDefs), ['unit.md'], 'current has the ticket-era unit.md alone, no tester');
  assert.match(cur.agentDefs['unit.md'], /^TICKET-ERA-UNIT\r?\n$/, 'current runs the ticket-era unit.md');
  for (const k of ['skills', 'rules', 'claudeJson', 'harnessCheckout']) assert.deepEqual(unit[k], cur[k], k);
  assert.deepEqual(unit.ancestors, [join(fx.unit.result.roundRoot, 'code', 'CLAUDE.md')]);
  // Each overlaid file's git blob, so a run names the definitions it used.
  assert.deepEqual(fx.unit.result.agentOverlay, [{ file: 'agents/unit.md', blob: fx.blobs['unit.md'] }, { file: 'agents/tester.md', blob: fx.blobs['tester.md'] }]);
  for (const arm of ['current', 'bare', 'solo']) assert.equal(fx[arm].result.agentOverlay, null, arm);
  assert.equal(fx.unit.result.agentOverlay.some((o) => 'patch' in o), false, 'unit applies no patch');
  assert.match(fx.unit.r.stdout, /subagents: none spawned/);
  assert.deepEqual(fx.unit.result.subagents.notes, ['none spawned: this unit run measures the unit agent working alone, not a unit spawning workers']);
});

test('#494: pair runs as the unit agent on today\'s unit.md with the pair patch applied, and overlays no tester.md', () => {
  const cur = fx.current.report;
  const unit = fx.unit.report;
  const pair = fx.pair.report;
  assert.deepEqual(pair.argv, unit.argv, 'pair runs the unit command: --agent unit');
  assert.equal(pair.prompt, cur.prompt);
  assert.deepEqual(pair.agents.sort(), [...cur.agents].sort(), 'no tester.md beside the ticket harness agents');
  const patch = readFileSync(join(dirname(RUN), 'arms', 'pair-unit.patch'), 'utf8');
  assert.ok(patch.startsWith('--- a/agents/unit.md'), 'the patch names the file it patches');
  assert.deepEqual(Object.keys(pair.agentDefs), ['unit.md']);
  assert.match(pair.agentDefs['unit.md'], /\r\n/, 'the CRLF source stays CRLF');
  assert.doesNotMatch(pair.agentDefs['unit.md'], /`tester`/, 'the tester step is gone');
  assert.match(pair.agentDefs['unit.md'], /writes the failing test first/);
  assert.match(pair.agentDefs['unit.md'], /^name: unit\r$/m);
  for (const k of ['skills', 'rules', 'claudeJson', 'harnessCheckout']) assert.deepEqual(pair[k], cur[k], k);
  // What was overlaid: the variant's blob, today's unit.md it came from, and the patch, each by its git blob.
  const roundless = join(home, 'pair-variant.md');
  put(roundless, pair.agentDefs['unit.md']);
  const cc = join(code, 'claude-config');
  assert.deepEqual(fx.pair.result.agentOverlay, [{
    file: 'agents/unit.md',
    blob: git(cc, 'hash-object', '--no-filters', '--', roundless),
    source: fx.blobs['unit.md'],
    patch: 'scripts/ab/arms/pair-unit.patch',
    patchBlob: git(cc, 'hash-object', '--no-filters', '--', join(dirname(RUN), 'arms', 'pair-unit.patch')),
  }]);
  assert.notEqual(fx.pair.result.agentOverlay[0].blob, fx.pair.result.agentOverlay[0].source);
  // A pair session that spawned a tester is flagged: it is not the pair arm.
  assert.deepEqual(fx.pair.result.subagents.types, ['tester']);
  assert.deepEqual(fx.pair.result.subagents.notes, ['pair spawned a tester: this run is not the pair arm, whose unit has no tester step']);
  assert.match(fx.pair.r.stdout, /note: pair spawned a tester/);
});

test('#494: a pair round whose live unit.md the patch no longer applies to fails before claude starts, naming both files', () => {
  const { r, report, result } = fx.drifted;
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes(`the pair arm's patch ${join(dirname(RUN), 'arms', 'pair-unit.patch')} no longer applies to ${join(code, 'claude-config', 'agents/unit.md')}`), r.stderr);
  assert.match(r.stderr, /expected "## Your job", found "## The job"/);
  assert.equal(report, null, 'claude never ran');
  assert.equal(result, null);
  assert.deepEqual(existsSync(join(drifted.temp, 'ab')) ? readdirSync(join(drifted.temp, 'ab')) : [], [], 'no round is left behind');
});

test('#401: the recorded overlay blobs hash the COPIED file in the round, not the overlay source', () => {
  // cpSync makes the copy byte-identical, so no recorded blob can tell the two apart: watch which path
  // reaches `git hash-object`. round.mjs binds spawnSync by name, so patch it and sync the ESM exports.
  const cp = createRequire(import.meta.url)('node:child_process');
  const real = cp.spawnSync;
  const hashed = [];
  cp.spawnSync = (cmd, args, ...rest) => {
    if (cmd === 'git' && args?.includes('hash-object')) hashed.push(args.slice(args.indexOf('--') + 1));
    return real(cmd, args, ...rest);
  };
  syncBuiltinESMExports();
  const saved = { token: process.env.CLAUDE_CODE_OAUTH_TOKEN, cfg: process.env.CLAUDE_CONFIG_DIR };
  process.env.CLAUDE_CODE_OAUTH_TOKEN = TOKEN;
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  try {
    const cc = join(code, 'claude-config');
    const ticket = { path: 'claude-config', issue: 1, parent: fx.parent, harness: fx.parent, merge: fx.merge, body: '## Done when\n- [ ] x\n' };
    const layout = roundLayout(ticket, 'direct-overlay', { tmp: join(home, 'td'), workspace: join(home, 'no-workspace') });
    const from = join(home, 'overlay-src', 'unit.md');
    put(from, 'OVERLAY-SRC\r\n');
    const to = join(layout.config, 'agents', 'unit.md');
    const out = prepareRound({ layout, ticket, arm: 'unit', source: cc, harnessSource: cc, overlay: [{ file: 'agents/unit.md', from, to }] }, { workspace: join(home, 'no-workspace') });
    assert.deepEqual(hashed, [[to]], 'git hash-object was given the copied file alone');
    assert.notEqual(to, from);
    assert.equal(readFileSync(to, 'utf8'), 'OVERLAY-SRC\r\n', 'the copy exists with the source bytes');
    assert.deepEqual(out.overlay, [{ file: 'agents/unit.md', blob: git(cc, 'hash-object', '--no-filters', '--', from) }]);
  } finally {
    cp.spawnSync = real;
    syncBuiltinESMExports();
    for (const [k, v] of [['CLAUDE_CODE_OAUTH_TOKEN', saved.token], ['CLAUDE_CONFIG_DIR', saved.cfg]]) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

test('#385: a unit round whose overlay source is missing fails before claude starts, naming the file', () => {
  const { r, report, result } = fx.missing;
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes(`the unit arm overlays ${join(code, 'claude-config', 'agents/tester.md')}, which does not exist`), r.stderr);
  assert.equal(report, null, 'claude never ran');
  assert.equal(result, null);
  assert.deepEqual(existsSync(join(missing.temp, 'ab')) ? readdirSync(join(missing.temp, 'ab')) : [], [], 'no round is left behind');
});

test('a live round runs to a result in every arm', () => {
  for (const arm of ARMS3) {
    assert.equal(fx[arm].r.status, 0, `${arm}: ${fx[arm].r.stderr}`);
    const res = fx[arm].result;
    assert.equal(res.arm, arm);
    assert.equal(res.claude.costUsd, 0.25);
    assert.equal(res.claude.turns, 2);
    assert.equal(res.harness, arm === 'bare' ? null : fx.parent);
    assert.equal(res.interventions, undefined, 'never measured, so not recorded');
  }
});

test('#374: solo runs the same harness as current, with the Agent and Workflow tools denied', () => {
  const cur = fx.current.report;
  const solo = fx.solo.report;
  const root = fx.solo.result.roundRoot;
  assert.deepEqual(solo.argv, [...cur.argv, '--disallowedTools', 'Agent,Workflow']);
  assert.deepEqual(solo.ancestors, [join(root, 'code', 'CLAUDE.md')]);
  for (const k of ['skills', 'agents', 'rules', 'claudeJson', 'prompt', 'harnessCheckout']) assert.deepEqual(solo[k], cur[k], k);
  assert.equal(solo.settings.hooks.SessionStart[0].hooks[0].args[0], `${join(root, 'code', 'claude-config').replace(/\\/g, '/')}/hooks/session-start.mjs`);
  assert.deepEqual(Object.keys(solo.settings.hooks), Object.keys(cur.settings.hooks));
  assert.deepEqual(solo.settings.permissions.deny.length, cur.settings.permissions.deny.length);
});

test("#374: each result records the round's subagents from its own transcripts: how many, their models, their share of tokens and cost", () => {
  assert.deepEqual(fx.current.result.subagents, {
    spawned: 1,
    models: ['claude-sonnet-5-5'],
    tokens: { subagent: 30, total: 180, share: 0.167 },
    costUsd: { subagent: 0.05, total: 0.25, share: 0.2 },
    types: [],
    reportedSpawned: 1,
    notes: [],
  });
  assert.match(fx.current.r.stdout, /subagents: 1 spawned on claude-sonnet-5-5, 16\.7% of tokens, 20% of cost/);
  for (const arm of ['bare', 'solo']) {
    assert.deepEqual(fx[arm].result.subagents, {
      spawned: 0,
      models: [],
      tokens: { subagent: 0, total: 150, share: 0 },
      costUsd: { subagent: 0, total: 0.25, share: 0 },
      types: [],
      reportedSpawned: 0,
      notes: [],
    }, arm);
    assert.match(fx[arm].r.stdout, /subagents: none spawned/, arm);
  }
});

test('C1: the checkout holds the parent only, with no branch, remote or object that leads to the fix', () => {
  for (const arm of ARMS3) {
    const rep = fx[arm].report;
    assert.equal(rep.fixVisible, false, arm);
    assert.doesNotMatch(rep.logAll, /the answer/, arm);
    assert.equal(rep.refs, '', arm);
    assert.equal(rep.remotes, '', arm);
    assert.doesNotMatch(readFileSync(join(fx[arm].dir, 'diff.patch'), 'utf8'), /SECRET-FIX/, arm);
  }
});

test('M2: the current arm runs the harness at its commit: ancestor CLAUDE.md, skills, agents, rules and rewritten hooks; bare gets none', () => {
  const cur = fx.current.report;
  const bare = fx.bare.report;
  const root = fx.current.result.roundRoot;
  assert.deepEqual(cur.ancestors, [join(root, 'code', 'CLAUDE.md')]);
  assert.match(readFileSync(cur.ancestors[0], 'utf8'), /^# ROOT-MARK\r?\n$/);
  assert.deepEqual(cur.skills, ['qa']);
  assert.deepEqual(cur.agents.sort(), ['implementer.md', 'unit.md']);
  assert.deepEqual(cur.rules, ['r.md'], 'the harness rules/ lands in the config dir');
  const hookArgs = cur.settings.hooks.SessionStart[0].hooks[0].args[0];
  assert.equal(hookArgs, `${join(root, 'code', 'claude-config').replace(/\\/g, '/')}/hooks/session-start.mjs`);
  assert.deepEqual(Object.keys(cur.settings.hooks), ['SessionStart'], 'the missing and the http hook are dropped');
  assert.equal(cur.settings.statusLine, undefined);
  assert.equal(cur.home, root);
  assert.equal(cur.userprofile, root);
  assert.equal(cur.cfg, join(root, '.claude'));
  assert.deepEqual(cur.claudeJson, { oauthAccount: { a: 1 } });
  assert.ok(!cur.argv.includes('--safe-mode'));
  assert.equal(cur.harnessCheckout, true);
  assert.deepEqual(bare.ancestors, []);
  assert.deepEqual(bare.skills, []);
  assert.deepEqual(bare.agents, []);
  assert.deepEqual(bare.rules, []);
  assert.equal(bare.settings.hooks, undefined);
  assert.equal(bare.argv[0], '--safe-mode');
  assert.equal(bare.harnessCheckout, false, 'no harness checkout in the bare round');
});

test('M2: both arms get the same prompt, the issue body alone', () => {
  assert.equal(fx.current.report.prompt, fx.bare.report.prompt);
  assert.equal(fx.current.report.prompt, '## Done when\n- [ ] it works\n');
});

test('M3: neither arm starts with any auto-memory or transcript', () => {
  for (const arm of ARMS3) assert.deepEqual(fx[arm].report.projects, [], arm);
});

test('Major A: the session alone gets CLAUDE_CODE_OAUTH_TOKEN; no login is copied and the value is written nowhere, result.json included', () => {
  for (const arm of ARMS3) {
    const { r, report, result, dir } = fx[arm];
    assert.equal(report.hasToken, true, arm);
    assert.deepEqual(report.credFiles, [], `${arm}: no credentials file in the round config`);
    for (const g of ['test', 'shrunk']) assert.match(readFileSync(join(dir, `gate-${g}.log`), 'utf8'), /"hasToken":false/, `${arm}: gate ${g} runs without it`);
    // The fake echoed the exact value to stderr, its transcript and its final message; each copy is redacted.
    assert.match(readFileSync(join(dir, 'claude.stderr.log'), 'utf8'), new RegExp(`env: ${TOKEN_PLACEHOLDER.replace(/[<>]/g, '\\$&')}`));
    assert.equal(result.claude.result, `done ${TOKEN_PLACEHOLDER}`, `${arm}: the final message in result.json`);
    const kept = arm === 'current' ? filesUnder(join(result.roundRoot, '.claude')) : [];
    for (const f of [...filesUnder(dir), ...kept]) assert.ok(!readFileSync(f, 'latin1').includes(TOKEN), `${arm}: token in ${f}`);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(TOKEN), `${arm}: token in the runner output`);
    // claude.json, claude.stderr.log, the transcript copy, result.json and the round's own transcript,
    // which is redacted before the round is removed too, in case the removal fails.
    assert.equal(result.tokenRedactions, 5, arm);
  }
});

test("#286: every git call the runner makes in the session's checkout runs without the token, so a command in the session's git config never sees it", () => {
  for (const arm of ARMS3) {
    const { report, gitConfig, gitCalls } = fx[arm];
    assert.match(gitConfig, /^HOME=/m, `${arm}: the config command ran`);
    assert.ok(!gitConfig.includes(TOKEN), `${arm}: the config command got the token`);
    if (process.platform === 'win32') continue;
    assert.deepEqual([...new Set(gitConfig.match(/^HOME=.*$/gm))], [`HOME=${report.home}`], arm);
    const calls = gitCalls.split('\n').map((l) => l.split('|')).filter(([, , args]) => args?.startsWith(`-C ${report.home}`));
    for (const verb of ['fetch', 'add', 'diff', 'log', '--no-replace-objects']) assert.ok(calls.some(([, , args]) => args.endsWith(` ${verb}`)), `${arm}: no git ${verb} logged`);
    for (const [token, , args] of calls) assert.equal(token, '', `${arm}: git ${args} got the token`);
    // The first call that may follow the session's own config is the diff's add; from there on, the round is home too.
    const after = calls.slice(calls.findLastIndex(([, , args]) => args.endsWith(' add')));
    assert.deepEqual([...new Set(after.map(([, h]) => h))], [report.home], arm);
  }
});

test('Major B and 3: the session and the gates find the round as home and as temp through every variable', () => {
  for (const arm of ARMS3) {
    const { report, result, dir } = fx[arm];
    const root = result.roundRoot;
    const tmp = join(root, 'tmp');
    const want = { home: root, userprofile: root, homeDrivePath: root, appData: join(root, 'AppData', 'Roaming'), localAppData: join(root, 'AppData', 'Local'), temp: tmp, tmp, tmpdir: tmp };
    for (const [k, v] of Object.entries(want)) assert.equal(report[k], v, `${arm} session ${k}`);
    assert.equal(report.dirsExist, true, arm);
    const gateEnv = JSON.parse(/^GATE-ENV (.*)$/m.exec(readFileSync(join(dir, 'gate-test.log'), 'utf8'))[1]);
    for (const [k, v] of Object.entries(want)) assert.equal(gateEnv[k], v, `${arm} gate ${k}`);
  }
});

test('Major 3: the round dir is removed after capture unless --keep, and a kept round names a PowerShell removal', () => {
  for (const arm of ['bare', 'solo']) {
    assert.equal(existsSync(fx[arm].result.roundRoot), false, `${arm}: removed`);
    assert.match(fx[arm].r.stdout, /removed the round dir/, arm);
  }
  assert.equal(existsSync(fx.current.result.roundRoot), true, 'current: --keep');
  assert.ok(fx.current.r.stdout.includes(`Remove-Item -Recurse -Force "${fx.current.result.roundRoot}"`));
  for (const arm of ARMS3) assert.doesNotMatch(fx[arm].r.stdout, /rm -rf/, arm);
});

test('M4: push is refused before any network and no credential helper or GitHub token reaches the session', () => {
  for (const arm of ARMS3) {
    const rep = fx[arm].report;
    assert.notEqual(rep.push.rc, 0, arm);
    assert.match(rep.push.out, /transport 'https' not allowed/, arm);
    assert.match(rep.sshPush.out, /transport 'ssh' not allowed/, arm);
    assert.equal(rep.localClone.rc, 0, `${arm}: a local clone works, as the repo's tests need: ${rep.localClone.out}`);
    assert.equal(rep.credHelpers, '', arm);
    assert.equal(rep.ghToken, null, arm);
    assert.equal(rep.ghConfig, join(fx[arm].result.roundRoot, '.config', 'gh'), arm);
  }
});

test('M4: gh cannot comment from the barrier env', { skip: !hasGh && 'gh not installed' }, () => {
  const layout = roundLayout({ id: 'x', path: 'claude-config', issue: 1 }, 'gh-probe', { tmp: join(home, 'g'), workspace: code });
  mkdirSync(layout.gh, { recursive: true });
  const r = spawnSync('gh', ['issue', 'comment', '1', '--repo', 'ab-barrier/none', '--body', 'x'], { encoding: 'utf8', env: childEnv(process.env, barrierEnv(layout)) });
  assert.notEqual(r.status, 0);
  assert.match(`${r.stdout}${r.stderr}`, /gh auth login|GH_TOKEN/);
});

test('M5 / Major 2 / round 6 A+B: a path the round served (a Read of hooks/README.md) is explained; a command that spells it, and every reach into the real workspace, config and temp (/tmp included), flag', () => {
  // The fixture's real temp is a host path. Git Bash has a /tmp of its own on Windows only; on Linux
  // /tmp is a plain path, so the session's /tmp lines name nothing under the fixture temp there.
  // scanContamination's own tests pin every mapping with fixed paths on any host.
  // The order of `paths` follows spelling order, which differs by host; compare them as a set.
  const bySet = (xs) => xs.map((x) => ({ ...x, paths: [...x.paths].sort() }));
  for (const arm of ARMS3) {
    const { result, dir } = fx[arm];
    const gitBashTmp = process.platform === 'win32' && result.tmpMapping.mapsTo !== 'round';
    assert.ok(existsSync(join(dir, 'transcripts', 'k', 's.jsonl')), arm);
    assert.deepEqual(
      bySet(result.contamination),
      bySet([
        { source: 'tool inputs', label: 'workspace', count: 3, paths: [LEAKS.workspace, README_PATH] },
        { source: 'tool inputs', label: 'config', count: 1, paths: [LEAKS.config] },
        { source: 'tool inputs', label: 'temp', count: gitBashTmp ? 2 : 1, paths: [LEAKS.temp, ...(gitBashTmp ? ['/tmp/claude/other-session'] : [])] },
        // #279: a piece of a tree line is no tree line, so `cat <live hook path>` flags though the tree spells the path.
        { source: 'edit content', label: 'workspace', count: 2, paths: [LEAKS.workspace, README_PATH] },
        ...['diff.patch', 'gate-test.log', 'gate-shrunk.log'].map((source) => ({ source, label: 'workspace', count: 1, paths: [LEAKS.workspace] })),
      ]),
      arm,
    );
    assert.deepEqual(
      result.contaminationExplained,
      [
        { source: 'transcripts', label: 'workspace', count: 1, paths: [README_PATH] },
        ...(gitBashTmp ? [{ source: 'transcripts', label: 'temp', count: 1, paths: ['/tmp'] }] : []),
        // #279: the Edit's old and new README line, each a whole line of the checkout at the parent.
        { source: 'edit content', label: 'workspace', count: 2, paths: [README_PATH] },
      ],
      arm,
    );
  }
  assert.notEqual(fx.current.result.roundRoot, fx.bare.result.roundRoot);
});

test("#290: each result records where the round env's Git Bash puts /tmp, or why the probe got no answer", () => {
  for (const arm of ARMS3) {
    const m = fx[arm].result.tmpMapping;
    assert.deepEqual(Object.keys(m), ['mapsTo', 'path', 'error', 'probes'], arm);
    assert.equal(m.probes.length, 2, `${arm}: asked before the session and after the gates`);
    if (process.platform === 'win32') assert.ok(['round', 'real', 'other'].includes(m.mapsTo), m.error);
    else assert.deepEqual([m.mapsTo, m.path, /bash\.exe.*ENOENT/.test(m.error)], [null, null, true], `${arm}: ${m.error}`);
  }
});

/** A copy of a finished round's results dir, its result.json changed by `edit`. */
function savedRound(from, edit = (r) => r) {
  const dir = join(tempDir('ab-rescan-'), 'r');
  cpSync(from, dir, { recursive: true });
  const file = join(dir, 'result.json');
  writeFileSync(file, `${JSON.stringify(edit(JSON.parse(readFileSync(file, 'utf8'))), null, 2)}\n`);
  return { dir, read: () => JSON.parse(readFileSync(file, 'utf8')) };
}
const rescan = (dir, args = [], temp = realTemp) =>
  spawnHarness(RUN, ['--rescan', dir, '--manifest', join(home, 'm', 'manifest.json'), ...args], { home, env: { TEMP: temp, TMP: temp, TMPDIR: temp } });

test('#290: a re-scan of a finished round, its checkout gone, finds what the round found, and rewrites the contamination fields alone', () => {
  for (const arm of ['bare', 'solo']) {
    const { result, dir: from } = fx[arm];
    assert.equal(existsSync(result.checkout), false, `${arm}: the round dir is gone`);
    const { dir, read } = savedRound(from, (r) => ({ ...r, contamination: [], contaminationExplained: [] }));
    const r = rescan(dir);
    assert.equal(r.status, 0, r.stderr);
    const { rescans, ...fields } = read();
    assert.deepEqual(fields, result, arm);
    // What it replaced, and the paths it went by, stay in the file.
    const [{ at, workspace, config, globalJson, ...trace }] = rescans;
    assert.ok(Date.parse(at) && workspace && config && globalJson, arm);
    assert.deepEqual(trace, { temp: realTemp, tmpMapsTo: null, contamination: [], contaminationExplained: [] }, arm);
    assert.match(r.stdout, /contamination: none -> workspace \(3x in tool inputs\), config \(1x in tool inputs\)/);
    assert.match(r.stdout, /contaminationExplained: none -> workspace \(1x in transcripts\)/);
    // Again, on the corrected file: nothing to change, nothing written.
    assert.match(rescan(dir).stdout, /contamination: unchanged/);
    assert.deepEqual(read(), { ...result, rescans }, arm);
  }
});

/** A round as round 2 left it: Windows paths, no recorded mapping, the session's own /tmp files flagged. */
const windowsRound = (edit = (r) => r) => {
  const saved = savedRound(fx.bare.dir, ({ tmpMapping, ...r }) => edit({ ...r, roundRoot: 'C:\\T\\ab\\r1d', contamination: [{ source: 'tool inputs', label: 'temp', count: 2, paths: ['/tmp/red.txt'] }], contaminationExplained: [] }));
  put(join(saved.dir, 'diff.patch'), '');
  for (const g of ['test', 'shrunk']) put(join(saved.dir, `gate-${g}.log`), 'ok\n');
  put(join(saved.dir, 'transcripts', 'k', 's.jsonl'), `${JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'node x > /tmp/red.txt; cat /tmp/red.txt' } }] } })}\n`);
  return saved;
};

test("#290: a result with no recorded mapping is re-scanned under the one it is given: round clears the session's own /tmp files, real keeps them", () => {
  const { dir, read } = windowsRound();
  const before = read();
  assert.match(rescan(dir, ['--tmp-maps', 'real'], 'C:\\T').stdout, /contamination: unchanged/);
  assert.deepEqual(read().contamination, before.contamination);
  // --dry-run prints the change and writes nothing.
  assert.match(rescan(dir, ['--tmp-maps', 'round', '--dry-run'], 'C:\\T').stdout, /contamination: temp \(2x in tool inputs\) -> none/);
  assert.deepEqual(read(), before);
  const r = rescan(dir, ['--tmp-maps', 'round'], 'C:\\T');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /contamination: temp \(2x in tool inputs\) -> none/);
  const { rescans, ...fields } = read();
  assert.deepEqual(fields, { ...before, contamination: [], contaminationExplained: [] });
  assert.deepEqual(rescans.map((x) => [x.tmpMapsTo, x.contamination]), [['round', before.contamination]]);

  // A recorded mapping is what the re-scan reads.
  const recorded = (mapsTo) => windowsRound((x) => ({ ...x, tmpMapping: { mapsTo } }));
  for (const [mapsTo, args, left] of [
    ['round', [], []],
    ['real', [], before.contamination],
    [null, [], before.contamination],
    // A probe that got no answer can be told the mapping afterwards.
    [null, ['--tmp-maps', 'round'], []],
  ]) {
    const saved = recorded(mapsTo);
    assert.equal(rescan(saved.dir, args, 'C:\\T').status, 0, String(mapsTo));
    assert.deepEqual(saved.read().contamination, left, String(mapsTo));
  }
});

test('#290: a re-scan that lacks something it needs refuses, names it and leaves result.json alone', () => {
  const round = ['--tmp-maps', 'round'];
  const refuses = (saved, args, why, temp = 'C:\\T') => {
    const before = readFileSync(join(saved.dir, 'result.json'), 'utf8');
    const r = rescan(saved.dir, args, temp);
    assert.notEqual(r.status, 0, String(why));
    assert.match(r.stderr, why);
    assert.equal(readFileSync(join(saved.dir, 'result.json'), 'utf8'), before);
  };
  refuses(windowsRound(), [], /records no \/tmp mapping.*--tmp-maps/);
  refuses(windowsRound(), ['--tmp-maps', 'elsewhere'], /--tmp-maps/);
  refuses(windowsRound((r) => ({ ...r, tmpMapping: { mapsTo: 'real' } })), round, /already records/);
  refuses(windowsRound(), round, /C:\\T\\ab\\r1d.*temp/, realTemp);
  refuses(windowsRound((r) => ({ ...r, ticket: 'gone-1' })), round, /gone-1/);
  refuses(windowsRound((r) => ({ ...r, parent: 'd'.repeat(40) })), round, /d{40}/);
  refuses(windowsRound((r) => ({ ...r, arm: 'current', harness: 'e'.repeat(40) })), round, /e{40}/);
  for (const piece of ['transcripts', 'diff.patch', 'gate-shrunk.log']) {
    const saved = windowsRound();
    rmSync(join(saved.dir, piece), { recursive: true });
    refuses(saved, round, new RegExp(`lacks ${piece.replace('.', '\\.')}`));
  }
  const none = rescan(join(home, 'no-such-round'), round);
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /no readable result\.json/);
});

test('Major C (round 6): when capture throws after claude.stderr.log, no token is left on disk, and the round is removed or, under --keep, named for removal', () => {
  for (const arm of ['current', 'bare']) {
    const { r } = fx.wreck[arm];
    assert.notEqual(r.status, 0, arm);
    assert.match(r.stderr, /does not have a commit checked out/, `${arm}: the capture failure is reported`);
    assert.ok(existsSync(join(fx.wreck[arm].dir, 'claude.stderr.log')), `${arm}: capture got past claude.stderr.log`);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(TOKEN), `${arm}: token in the runner output`);
  }
  for (const f of [...filesUnder(wreck.out), ...filesUnder(wreck.temp)]) assert.ok(!readFileSync(f, 'latin1').includes(TOKEN), `token in ${f}`);
  assert.match(fx.wreck.bare.r.stdout, /removed the round dir/);
  const left = readdirSync(join(wreck.temp, 'ab'));
  assert.equal(left.length, 1, 'only the --keep round is left');
  assert.ok(fx.wreck.current.r.stdout.includes(`Remove-Item -Recurse -Force "${join(wreck.temp, 'ab', left[0])}"`));
  assert.ok(existsSync(join(wreck.temp, 'ab', left[0], '.claude', 'projects', 'k', 's.jsonl')), 'the kept transcript is there, redacted');
});

test('#279 #286: when token redaction throws mid-walk, every other file is still redacted, result.json is still written, the round is still removed or, under --keep, named for removal, and the run fails naming the file', () => {
  for (const arm of ['current', 'bare']) {
    const { r, result } = fx.locked[arm];
    assert.notEqual(r.status, 0, arm);
    // The paid round's result, as the same arm's unlocked round has it.
    for (const k of ['gates', 'diffStat']) assert.deepEqual(result?.[k], fx[arm].result[k], `${arm}: ${k}`);
    // current's subagent transcript and its copy hold the token too, as the model.
    const forged = arm === 'current';
    assert.equal(result.tokenRedactions, fx[arm].result.tokenRedactions + (forged ? 2 : 0), arm);
    const { models, ...rest } = result.subagents;
    const { models: plain, ...expected } = fx[arm].result.subagents;
    assert.deepEqual(rest, expected, arm);
    assert.deepEqual(models, forged ? [TOKEN_PLACEHOLDER] : plain, arm);
    assert.equal(result.claude.costUsd, 0.25, arm);
    assert.ok(result.contamination.some((x) => x.source === 'tool inputs' && x.label === 'workspace'), arm);
    // Once for the results dir and once for the round's transcripts, though each is walked twice.
    const named = r.stderr.split('\n').filter((l) => /could not redact the token/.test(l));
    assert.equal(named.length, 2, r.stderr);
    for (const l of named) assert.ok(l.includes(`n-${TOKEN_PLACEHOLDER}.txt`), l);
    // On Linux locked.txt is a link, which is not copied to the results dir.
    assert.equal(named.filter((l) => l.includes('locked.txt')).length, process.platform === 'linux' ? 1 : 2, r.stderr);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(TOKEN), `${arm}: token in the runner output`);
  }
  assert.match(fx.locked.bare.r.stdout, /removed the round dir/);
  const left = readdirSync(join(locked.temp, 'ab'));
  assert.equal(left.length, 1, 'only the --keep round is left');
  if (process.platform !== 'win32') {
    // A transcript the scan could not read: recorded and named, and the run is not graded as clean.
    const shut = join(locked.temp, 'ab', left[0], '.claude', 'projects', 'k', 'shut');
    const unread = [join('k', 'gone.jsonl'), join('k', `l-${TOKEN_PLACEHOLDER}`), ...(process.platform === 'linux' ? [join('k', 'locked.txt')] : [])];
    try {
      readdirSync(shut); // root can
    } catch {
      unread.push(join('k', 'shut'));
    }
    for (const arm of ['current', 'bare']) {
      const { r, result, dir } = fx.locked[arm];
      assert.deepEqual(result.unscanned.sort(), unread, arm);
      assert.ok(unread.every((f) => r.stdout.split('\n').some((l) => /scan could not read/.test(l) && l.includes(f))), r.stdout);
      for (const f of unread) assert.ok(r.stderr.split('\n').some((l) => /could not save/.test(l) && l.includes(f)), `${f} in: ${r.stderr}`);
      assert.match(exclusionReason({ ...result, contamination: [] }), /^unscanned: .*gone\.jsonl/);
      const again = spawnHarness(RUN, ['--rescan', dir, '--manifest', join(home, 'm', 'manifest.json'), '--tmp-maps', 'round'], { home, env: { TEMP: locked.temp, TMP: locked.temp, TMPDIR: locked.temp } });
      assert.match(again.stderr, /lacks .*gone\.jsonl/, arm);
    }
    chmodSync(shut, 0o755);
  }
  assert.ok(fx.locked.current.r.stdout.includes(`Remove-Item -Recurse -Force "${join(locked.temp, 'ab', left[0])}"`));
  // Only the locked file and its transcript copy keep the token.
  const holding = [...filesUnder(locked.out), ...filesUnder(locked.temp)].filter((f) => readFileSync(f, 'latin1').includes(TOKEN));
  assert.ok(holding.every((f) => f.endsWith('locked.txt')), holding.join(', '));
  for (const f of holding) chmodSync(f, 0o644);
});

test('grade.mjs excludes a contaminated run, holds a packet that still names its arm, packets the rest, and counts both per arm', () => {
  const out = join(home, 'grade-out');
  const runs = join(out, 'runs', 'claude-config-1');
  cpSync(fx.bare.dir, join(runs, 'bare-r1'), { recursive: true });
  const cleanCopy = (name, run) => {
    cpSync(fx.current.dir, join(runs, name), { recursive: true });
    const f = join(runs, name, 'result.json');
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), run, contamination: [] }));
  };
  cleanCopy('current-r1', 1);
  cleanCopy('current-r2', 2);
  // A diff that legitimately adds a commit-template line still can't go to a grader blind; only its packet is held.
  appendFileSync(join(runs, 'current-r2', 'diff.patch'), 'diff --git a/tmpl.md b/tmpl.md\n+**What:** <mechanism>\n');
  const r = spawnHarness(GRADE, ['--out', out, '--manifest', join(home, 'm', 'manifest.json')], { home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 packet\(s\) in .*; excluded as contaminated or unscanned: bare 1, current 0, solo 0, unit 0, pair 0; held as still identifying their arm: bare 0, current 1, solo 0, unit 0, pair 0/);
  assert.equal(readdirSync(join(out, 'packets')).length, 1);
  const key = JSON.parse(readFileSync(join(out, 'blind-key.json'), 'utf8'));
  assert.deepEqual(Object.values(key.packets), [{ ticket: 'claude-config-1', arm: 'current', run: 1 }]);
  assert.deepEqual(key.excluded.map((x) => [x.ticket, x.arm, x.run]), [['claude-config-1', 'bare', 1]]);
  assert.match(key.excluded[0].reason, /^contaminated: workspace 3x in tool inputs, /);
  assert.deepEqual(key.held.map((x) => [x.ticket, x.arm, x.run]), [['claude-config-1', 'current', 2]]);
  assert.match(key.held[0].reason, /commit-body vocabulary/);
});

test('the diff holds every change the session left, and gates are judged on output as well as exit code', () => {
  for (const arm of ARMS3) {
    const { result, dir } = fx[arm];
    const diff = readFileSync(join(dir, 'diff.patch'), 'utf8');
    assert.match(diff, /new\.txt/);
    assert.match(diff, /\+changed/);
    assert.equal(result.baseline.changedFromParent, 0);
    assert.deepEqual(result.gates.map((g) => [g.name, g.exit, g.rc]), [['test', 0, 0], ['shrunk', 0, 1]]);
    assert.match(result.gates[1].reason, /requireMatch/);
    assert.equal(existsSync(join(dir, 'setup.log')), false, 'no setup step: the product tickets that had one are gone');
  }
});
