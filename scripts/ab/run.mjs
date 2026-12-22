#!/usr/bin/env node
// run.mjs: the #271 A/B runner, bare Claude Code vs the harness at the ticket's parent, with and without
// subagents (#374) and as the unit agent (#385), on replayed claude-config tickets.
//
//   node scripts/ab/run.mjs --dry-run [--only <ticket>] [--arm bare|current|solo|unit|pair] [--run <n>] [--out <dir>] [--manifest <file>]
//   node scripts/ab/run.mjs --only <ticket> --arm <bare|current|solo|unit|pair> --run <n> [--keep] [--out <dir>] [--manifest <file>] [--timeout-min 120]
//   node scripts/ab/run.mjs --rescan <results dir> [--tmp-maps round|real] [--dry-run] [--manifest <file>]
//
// Auth: a live run refuses to start without CLAUDE_CODE_OAUTH_TOKEN, and never copies your login.
// Create a token once with `claude setup-token`, then run each cleared round from your own PowerShell
// with the token set there only:
//   $env:CLAUDE_CODE_OAUTH_TOKEN = Read-Host; node scripts/ab/run.mjs --only <ticket> --arm <a> --run <n>
// Not as a persistent user env var: every Claude Code session would run on that token.
//
// A round is one (ticket, arm, run), built by round.mjs under <tmp>/ab/<round id>: the ticket repo at
// its parent with no route to the fix, a home and temp (HOME, USERPROFILE, HOMEDRIVE+HOMEPATH, APPDATA,
// LOCALAPPDATA, TEMP, TMP, TMPDIR), Claude config, gh and git of its own, and for every arm but bare
// the harness checked out at the ticket's harness commit. The issue body goes to `claude -p` on
// stdin; bare adds --safe-mode, solo denies the Agent and Workflow tools, unit overlays today's
// agents/unit.md and agents/tester.md and runs the session as the unit agent, pair (#494) runs it as unit
// does on today's agents/unit.md with arms/pair-unit.patch applied (no tester step, no tester.md), nothing
// else differs. Then
// the session's diff (committed, staged, unstaged, untracked, against the tree it started from), the
// repo's own gates, claude's cost, turns and wall time, the round's transcripts with the subagents they
// show (count, models, share of tokens and $), and a scan of transcripts, the diff's added lines and
// gate logs for reaches into the real workspace, config or temp go to <out>/runs/<ticket>/<arm>-r<n>/. However the
// round ends, a failed capture included, the token is redacted from the results and the round's
// transcripts and the round dir is removed (--keep retains it). A live run takes exactly one round, so
// each is cleared on its own; --dry-run prints the commands, paths and estimate and touches nothing.
// --rescan runs today's contamination scan over a finished round's results dir and rewrites the
// contamination fields of its result.json, keeping the old ones under `rescans`; it runs no model and
// needs no token.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { die, git, isMain, log, parseArgs, readIfExists, workspaceRoot } from '../lib.mjs';
import { ARMS, DEFAULT_OUT, HARNESS_PATH, RUN_COMMAND, addedLines, claudeCommand, gateVerdict, loadManifest, parseClaudeJson, planRound, readResult, samePath, scanContamination, scanRoots, selectRounds, spawnedTypes, subagentMetrics, subagentNotes, tokenHelp, tokenHow, transcriptParts, usesHarness } from './ab-lib.mjs';
import { TOKEN_PLACEHOLDER, heldTmpMapping, must, prepareRound, probeTmpMapping, realClaudePaths, redactSecret, redactText, releaseRound, runClaude, saveTranscripts, transcriptText, treeExplains, treeHasLine } from './round.mjs';

const MANIFEST = join(dirname(fileURLToPath(import.meta.url)), 'manifest.json');

/** Display form of an argv: an arg with a space or shell metacharacter is double-quoted. */
const show = (argv) => argv.map((a) => (/[\s"'*$&|<>;()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');

/** Cost and turns of every finished run under `out`, for the estimate; an unreadable result is skipped. */
function measuredRuns(out) {
  const runs = join(out, 'runs');
  if (!existsSync(runs)) return [];
  const found = [];
  for (const ticketId of readdirSync(runs)) {
    for (const name of readdirSync(join(runs, ticketId))) {
      const r = readResult(join(runs, ticketId, name, 'result.json'));
      if (r?.claude) found.push({ ticketId, costUsd: r.claude.costUsd, turns: r.claude.turns });
    }
  }
  return found;
}

function printPlan(p, cmd) {
  const e = p.estimate;
  const l = p.layout;
  log(`== ${p.ticket.id} ${p.arm} r${p.run}: est. $${e.usd}, ~${e.turns} turns (${e.basis}); hard cap --max-budget-usd ${e.budgetUsd}`);
  log(`  round:    ${l.root} (HOME, USERPROFILE, HOMEDRIVE+HOMEPATH, APPDATA, LOCALAPPDATA, TEMP, TMP and TMPDIR; CLAUDE_CONFIG_DIR ${l.config}, empty projects/ so no memory)`);
  log('  auth:     CLAUDE_CODE_OAUTH_TOKEN from your env, to claude only (not the gates); no login is copied');
  log(`  checkout: ${l.checkout}`);
  log(`  results:  ${p.resultsDir}`);
  for (const c of p.fetch) log(`  $ ${show(c)}`);
  log('    (the fix commit must be absent)');
  if (usesHarness(p.arm)) log(`  harness: claude-config at ${p.ticket.harness} -> ${l.harness}; skills, agents and hooks from it, its workspace/ as the ancestor CLAUDE.md chain`);
  else log('  harness: none (--safe-mode, no CLAUDE.md above the checkout, no hooks in settings)');
  if (p.arm === 'solo') log('  harness: as current, with the Agent and Workflow tools removed (--disallowedTools): no subagents');
  if (p.arm === 'pair') log(`  harness: as current, plus agents/unit.md from ${p.harnessSource} with ${p.overlay[0].patch} applied (today's unit definition minus its tester step: the implementer writes its own failing test first) into ${join(l.config, 'agents')}; no tester.md overlaid, and the session run as the unit agent (--agent unit)`);
  if (p.arm === 'unit') log(`  harness: as current, plus ${p.overlay.map((o) => o.file).join(' and ')} overlaid from ${p.harnessSource} (today's definitions, not the ticket's) into ${join(l.config, 'agents')}, and the session run as the unit agent (--agent unit)`);
  log('  barrier: no remote, no gh login, no git credential helper or network transport (file stays, for the repo\'s tests); deny rules on the real workspace and config');
  log(`  $ ${show([...cmd, ...p.claude.args])} < ${join(p.resultsDir, 'prompt.md')}    (in the checkout)`);
  log('  $ git add -A into a scratch index, then git diff --cached --binary <baseline tree>    (diff.patch; the baseline is written before claude)');
  for (const g of p.gates) log(`  $ ${g.cmd}    (gate ${g.name}${g.requireMatch ? `, needs /${g.requireMatch}/` : ''}${g.failIf ? `, fails on /${g.failIf}/` : ''})`);
  log('  writes: the results dir; the round dir is removed after capture (--keep retains it)');
}

/** Contamination entries on one line. */
const reaches = (found) => found.map((x) => `${x.label} (${x.count}x in ${x.source})`).join(', ');

if (isMain(import.meta.url)) await main();

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.rescan) {
    try {
      return rescan(String(args.rescan), { tmpMaps: args['tmp-maps'], manifestFile: args.manifest, dry: Boolean(args['dry-run']) });
    } catch (e) {
      die(e.message);
    }
  }
  const dry = Boolean(args['dry-run']);
  if (!dry && !(typeof args.only === 'string' && typeof args.arm === 'string' && typeof args.run === 'string')) {
    die(`a live run takes exactly one round: --only <ticket> --arm <${ARMS.join('|')}> --run <n> (or --dry-run to preview any selection)`);
  }
  if (!dry && !process.env.CLAUDE_CODE_OAUTH_TOKEN) die(tokenHelp(RUN_COMMAND));
  const manifest = loadManifest(args.manifest || MANIFEST);
  const out = args.out || DEFAULT_OUT;
  const measured = measuredRuns(out);
  let rounds;
  try {
    rounds = selectRounds(manifest, { only: args.only, arm: args.arm, run: args.run });
  } catch (e) {
    die(e.message);
  }
  const workspace = workspaceRoot();
  const where = { tmp: tmpdir(), workspace, out, roundId: dry ? '<round-id>' : randomBytes(4).toString('hex') };
  const plans = rounds.map((r) => planRound(manifest, r.ticket, r.arm, r.run, where, measured));
  const cmd = claudeCommand();
  for (const p of plans) printPlan(p, cmd);
  if (dry) {
    const usd = (ps) => Math.round(ps.reduce((s, p) => s + p.estimate.usd, 0) * 100) / 100;
    const turns = plans.reduce((s, p) => s + p.estimate.turns, 0);
    // Per arm too, so a clearance for the whole set shows what each arm costs.
    const perArm = ARMS.map((a) => [a, plans.filter((p) => p.arm === a)]).filter(([, ps]) => ps.length);
    log(`total: ${plans.length} round(s), est. $${usd(plans)}, ~${turns} turns; ${perArm.map(([a, ps]) => `${a} ${ps.length} $${usd(ps)}`).join(', ')} (dry run: nothing ran)`);
    if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) log(`CLAUDE_CODE_OAUTH_TOKEN is not set: a live round will refuse to start. ${tokenHow(RUN_COMMAND)}`);
    return;
  }
  try {
    await runRound(plans[0], cmd, { workspace, keep: Boolean(args.keep), timeoutMs: Number(args['timeout-min'] ?? 120) * 60_000 });
  } catch (e) {
    die(e.message);
  }
}

/** One round. Once its dir is claimed, whatever path the round takes (a capture that throws
 *  included), the token is redacted from the results dir and the round's transcripts, and then the
 *  round dir is removed, or under --keep named for removal. A redaction that throws doesn't stop the
 *  other, the release or result.json; the round then fails with every error, the token redacted there too
 *  (a file name can hold it). */
async function runRound(p, cmd, { workspace, keep, timeoutMs }) {
  const l = p.layout;
  if (existsSync(join(p.resultsDir, 'result.json'))) throw new Error(`${p.resultsDir} already holds a result; move it aside to re-run this round`);
  if (existsSync(l.root)) throw new Error(`${l.root} exists; a round starts fresh`);
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  mkdirSync(p.resultsDir, { recursive: true });
  const errors = [];
  const attempt = async (step) => {
    try {
      await step();
    } catch (e) {
      errors.push(e.message);
    }
  };
  await attempt(() => playRound(p, cmd, { workspace, timeoutMs, token, errors }));
  await attempt(() => redactSecret(p.resultsDir, token));
  await attempt(() => redactSecret(join(l.config, 'projects'), token));
  await releaseRound(l.root, keep);
  if (errors.length) throw new Error(redactText([...new Set(errors)].join('\n'), token)[0]);
}

/** Build the round, run the session, capture it and write result.json. A transcript that can't be saved
 *  goes into `errors`, so the paid round keeps its result. */
async function playRound(p, cmd, { workspace, timeoutMs, token, errors }) {
  const l = p.layout;
  const { env, prompt, overlay } = prepareRound(p, { workspace });
  writeFileSync(join(p.resultsDir, 'prompt.md'), prompt);

  // The tree the session starts from: the parent, plus whatever a fresh checkout re-cleans (line
  // endings under the copied git config). The diff is taken against it, so it holds the session's work only.
  // Every git call in the checkout runs under the round's env, which holds no token: the session can write
  // the checkout's git config, and git runs commands from it (#286).
  const baseIndex = join(p.resultsDir, 'baseline.index');
  const benv = { ...env, GIT_INDEX_FILE: baseIndex };
  must(['git', '-C', l.checkout, 'add', '-A'], { env: benv });
  const baseline = {
    tree: must(['git', '-C', l.checkout, 'write-tree'], { env: benv }).trim(),
    changedFromParent: must(['git', '-C', l.checkout, 'diff', '--cached', '--name-only', p.ticket.parent], { env: benv }).split('\n').filter(Boolean).length,
  };
  rmSync(baseIndex, { force: true });

  const probeTmp = () => probeTmpMapping(env, { roundTmp: l.tmp, realTemp: tmpdir() });
  const tmpBefore = probeTmp();
  log(`running claude (${p.ticket.id} ${p.arm} r${p.run}) in ${l.checkout}; this takes a while`);
  const started = new Date();
  const c = await runClaude(cmd, p.claude.args, { cwd: l.checkout, env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: token }, input: prompt, timeoutMs });
  const wallMs = Date.now() - started.getTime();
  const { claude, diffStat, gates, tmpMapping, contamination, contaminationExplained, unscanned, subagents } = capture(p, { env, workspace, c, baseline, tmpBefore, probeTmp, errors });
  // The token is redacted from every file in the results dir and the round's transcripts (runRound
  // does it again whatever happens, and reports what still fails), and from result.json before it is written.
  let tokenRedactions = 0;
  for (const dir of [p.resultsDir, join(l.config, 'projects')]) {
    try {
      tokenRedactions += redactSecret(dir, token);
    } catch (e) {
      tokenRedactions += e.redacted;
    }
  }
  const result = {
    ticket: p.ticket.id,
    arm: p.arm,
    run: p.run,
    roundId: l.root.split(/[\\/]/).pop(),
    roundRoot: l.root,
    checkout: l.checkout,
    parent: p.ticket.parent,
    harness: usesHarness(p.arm) ? p.ticket.harness : null,
    agentOverlay: overlay,
    command: [...cmd, ...p.claude.args],
    startedAt: started.toISOString(),
    wallMs,
    claude,
    baseline,
    diffStat,
    gates,
    tmpMapping,
    contamination,
    contaminationExplained,
    unscanned,
    subagents,
    estimate: p.estimate,
  };
  // The final message rides in result.json (claude.result): redact it before it is written, and count it.
  const [json, inResult] = redactText(JSON.stringify(result), token);
  if (inResult) tokenRedactions++;
  const saved = JSON.parse(json);
  writeFileSync(join(p.resultsDir, 'result.json'), `${JSON.stringify({ ...saved, tokenRedactions }, null, 2)}\n`);
  log(`done ${p.ticket.id} ${p.arm} r${p.run}: $${claude.costUsd ?? '?'} (est. $${p.estimate.usd}), ${claude.turns ?? '?'} turns, ${Math.round(wallMs / 60_000)} min, ${diffStat.files} file(s) +${diffStat.insertions}/-${diffStat.deletions}, gates ${gates.map((g) => `${g.name}:${g.rc}`).join(' ')}`);
  const pct = (x) => (x === null ? '?' : `${Math.round(x * 1000) / 10}%`);
  log(`subagents: ${subagents.spawned ? `${subagents.spawned} spawned on ${saved.subagents.models.join(', ') || '?'}, ${pct(subagents.tokens.share)} of tokens, ${pct(subagents.costUsd?.share ?? null)} of cost` : 'none spawned'}`);
  for (const n of saved.subagents.notes) log(`note: ${n}`);
  if (contamination.length) log(`WARNING: the run reached the real ${reaches(contamination)}; grade.mjs excludes it. See ${join(p.resultsDir, 'result.json')}`);
  if (contaminationExplained.length) log(`note: ${contaminationExplained.reduce((n, x) => n + x.count, 0)} real-path mention(s) in what the round served are explained, not flagged (the round's own files spell them, or bare /tmp)`);
  if (unscanned.length) log(`WARNING: the contamination scan could not read ${saved.unscanned.join(', ')}; grade.mjs excludes the run`);
  if (tokenRedactions) log(`WARNING: the session wrote its OAuth token out; redacted as ${TOKEN_PLACEHOLDER} in ${tokenRedactions} file(s)`);
  if (!claude.ok) log(`WARNING: claude's output was not a result (exit ${c.status}${c.timedOut ? ', timed out' : ''}); see ${join(p.resultsDir, 'claude.stderr.log')}`);
  log(`results: ${p.resultsDir}`);
}

/** After the session: its output, its diff, the gates, its transcripts and the contamination scan, written to the results dir. */
function capture(p, { env, workspace, c, baseline, tmpBefore, probeTmp, errors }) {
  const l = p.layout;
  writeFileSync(join(p.resultsDir, 'claude.json'), c.stdout);
  writeFileSync(join(p.resultsDir, 'claude.stderr.log'), c.stderr);
  const claude = { ...parseClaudeJson(c.stdout), exit: c.status, timedOut: c.timedOut };

  // The diff against the baseline through a scratch index: commits, staged, unstaged and untracked
  // (not ignored) files alike, and the checkout's own index stays as the session left it. Without the
  // session's replace refs, which could show the baseline as its own tree and empty the diff (#286).
  const index = join(p.resultsDir, 'scratch.index');
  const genv = { ...env, GIT_INDEX_FILE: index, GIT_NO_REPLACE_OBJECTS: '1' };
  must(['git', '-C', l.checkout, 'add', '-A'], { env: genv });
  writeFileSync(join(p.resultsDir, 'diff.patch'), must(['git', '-C', l.checkout, 'diff', '--cached', '--binary', baseline.tree], { env: genv }));
  const numstat = must(['git', '-C', l.checkout, 'diff', '--cached', '--numstat', baseline.tree], { env: genv });
  rmSync(index, { force: true });
  const diffStat = { files: 0, insertions: 0, deletions: 0 };
  for (const line of numstat.split('\n').filter(Boolean)) {
    const [a, d] = line.split('\t');
    diffStat.files++;
    diffStat.insertions += Number(a) || 0;
    diffStat.deletions += Number(d) || 0;
  }
  writeFileSync(join(p.resultsDir, 'commits.txt'), git(l.checkout, ['log', '--format=%H %s', `${p.ticket.parent}..HEAD`], { env }).out);

  const gates = [];
  for (const g of p.gates) {
    const r = spawnSync(g.cmd, { cwd: l.checkout, shell: true, encoding: 'utf8', env, maxBuffer: 256 * 1024 * 1024 });
    const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    writeFileSync(join(p.resultsDir, `gate-${g.name}.log`), output);
    const exit = r.status ?? -1;
    const v = gateVerdict(g, exit, output);
    gates.push({ name: g.name, cmd: g.cmd, exit, rc: v.rc, reason: v.reason, output });
    log(`EXIT:${exit} ${g.name} (${g.cmd})${v.reason ? ` -> rc ${v.rc}: ${v.reason}` : ''}`);
  }

  const { jsonl, failed, unscanned } = saveTranscripts(join(l.config, 'projects'), join(p.resultsDir, 'transcripts'));
  if (failed.length) errors.push(`could not save ${failed.length} transcript file(s) or folder(s): ${failed.join(', ')}`);
  const tmpMapping = heldTmpMapping(tmpBefore, probeTmp());
  const scan = scanRound({
    jsonl,
    diff: readIfExists(join(p.resultsDir, 'diff.patch')) ?? '',
    gates,
    roundRoot: l.root,
    checkout: { repo: l.checkout, sha: p.ticket.parent },
    harness: usesHarness(p.arm) ? { repo: l.harness, sha: p.ticket.harness } : null,
    tmpMapsTo: tmpMapping.mapsTo,
    workspace,
    env,
  });
  // #374: the subagents the round's own transcripts show, beside the count claude reports.
  // #494: the agent types it spawned, so a pair run that spawned a tester is named.
  const metrics = { ...subagentMetrics(jsonl, claude.modelUsage), types: spawnedTypes(jsonl) };
  const subagents = { ...metrics, reportedSpawned: claude.subagentsSpawned, notes: subagentNotes(p.arm, metrics, claude.subagentsSpawned) };
  return { claude, diffStat, gates: gates.map(({ output, ...g }) => g), tmpMapping, contamination: scan.flagged, contaminationExplained: scan.explained, unscanned, subagents };
}

/** The contamination scan of one round, at capture or later: its transcripts, its diff, its gates' logs
 *  ([{name, output}]), and the `checkout` and `harness` ({repo, sha}) whose files explain what it was served.
 *  git reads those under `env`; without one, under the runner's own, its tokens left out. */
function scanRound({ jsonl, diff, gates, roundRoot, checkout, harness, tmpMapsTo, workspace, env }) {
  // Model-written code runs in the gates too, so their logs and the diff's added lines are scanned with
  // the transcripts. The round is masked (it sits under the real temp, which Git Bash can also spell /tmp).
  // What the session wrote (its tool inputs, its diff) always flags, but for a line an Edit, Write or
  // MultiEdit wrote that the checkout holds verbatim at the parent (user, 2026-10-19). In what the round
  // served, a path the round's own tree spells, at the parent or the harness commit, is explained.
  const { inputs, edits, served } = transcriptParts(jsonl);
  const sources = { transcripts: served, 'tool inputs': inputs, 'edit content': edits, 'diff.patch': addedLines(diff) };
  for (const g of gates) sources[`gate-${g.name}.log`] = g.output;
  const real = realClaudePaths();
  return scanContamination(sources, scanRoots({ workspace, config: real.config, globalJson: real.globalJson, temp: tmpdir() }), {
    mask: [roundRoot],
    explains: treeExplains([checkout, ...(harness ? [harness] : [])], env),
    lineExplains: treeHasLine([checkout], env),
    tmp: tmpdir(),
    tmpMapsTo,
    written: ['tool inputs', 'diff.patch'],
    byLine: ['edit content'],
  });
}

/** Scan a finished round again from its results dir and rewrite result.json's contamination fields. The
 *  round's checkouts are gone, so the workspace's own repos answer for them at the recorded commits.
 *  `rescans` keeps what each re-scan replaced and the paths it went by. Throws, writing nothing, when
 *  anything the scan reads is missing. `tmpMaps` is the /tmp mapping of a result that records none (before
 *  #290) or whose probe got no answer. */
function rescan(dir, { tmpMaps, manifestFile, dry }) {
  const file = join(dir, 'result.json');
  const result = readResult(file);
  if (!result) throw new Error(`no readable result.json in ${dir}`);
  const recorded = result.tmpMapping?.mapsTo ?? null;
  if (recorded && tmpMaps !== undefined) throw new Error(`${file} already records its /tmp mapping (${recorded}): drop --tmp-maps`);
  if (!['round', 'real'].includes(tmpMaps) && (!result.tmpMapping || tmpMaps !== undefined)) throw new Error(`${file} records no /tmp mapping: say where the session's Git Bash put /tmp with --tmp-maps round (the round's own tmp) or --tmp-maps real (the real temp)`);
  // The real paths come from this shell's env, so it has to be the round's: same machine, user and temp.
  const root = String(result.roundRoot);
  if (!samePath(join(tmpdir(), 'ab', root.split(/[\\/]/).pop()), root)) throw new Error(`the round ran in ${root}, which is not under this shell's temp (${tmpdir()}): re-scan from the machine and shell the round ran from`);
  const ticket = loadManifest(manifestFile || MANIFEST).tickets.find((t) => t.id === result.ticket);
  if (!ticket) throw new Error(`the manifest holds no ticket ${result.ticket}, so its repo is unknown`);

  const workspace = workspaceRoot();
  const checkout = { repo: join(workspace, ticket.path), sha: result.parent };
  const harness = usesHarness(result.arm) ? { repo: join(workspace, HARNESS_PATH), sha: result.harness } : null;
  for (const { repo, sha } of [checkout, harness].filter(Boolean)) {
    if (git(repo, ['cat-file', '-e', `${sha}^{tree}`]).code !== 0) throw new Error(`${repo} does not hold ${sha}, whose files the scan reads: fetch it first`);
  }
  const jsonl = transcriptText(join(dir, 'transcripts'));
  const diff = readIfExists(join(dir, 'diff.patch'));
  const gates = result.gates.map(({ name }) => ({ name, output: readIfExists(join(dir, `gate-${name}.log`)) }));
  const lacks = [...(jsonl ? [] : ['transcripts']), ...(result.unscanned ?? []), ...(diff === null ? ['diff.patch'] : []), ...gates.filter((g) => g.output === null).map((g) => `gate-${g.name}.log`)];
  if (lacks.length) throw new Error(`${dir} lacks ${lacks.join(', ')}: the scan reads every saved piece`);

  const tmpMapsTo = recorded ?? tmpMaps ?? null;
  const scan = scanRound({ jsonl, diff, gates, roundRoot: root, checkout, harness, tmpMapsTo, workspace });
  const now = { contamination: scan.flagged, contaminationExplained: scan.explained };
  const was = { contamination: result.contamination ?? [], contaminationExplained: result.contaminationExplained ?? [] };
  const same = (field) => JSON.stringify(was[field]) === JSON.stringify(now[field]);
  for (const field of Object.keys(now)) log(`${field}: ${same(field) ? 'unchanged' : `${reaches(was[field]) || 'none'} -> ${reaches(now[field]) || 'none'}`}`);
  if (dry || Object.keys(now).every(same)) return log(`re-scanned ${file}; nothing written`);
  const rescans = [...(result.rescans ?? []), { at: new Date().toISOString(), workspace, ...realClaudePaths(), temp: tmpdir(), tmpMapsTo, ...was }];
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ ...result, ...now, rescans }, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
  log(`re-scanned ${file}`);
}
