// scripts/test/audit-lib.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkStamps, commandHead, createCollector, currentGenerations, FIT_GAP, FIT_MIN_RUNS, fitFlags, priceUsage, parseHookBlock, walkTranscripts, readJsonl, renderMarkdown, staleStamps, transcriptWindows, windowSplitter } from '../audit-lib.mjs';
import { tempDir } from './_spawn.mjs';

// $/MTok — round numbers so expected costs are easy to read
const PRICES = {
  verified: '2026-10-08',
  webSearchPer1k: 10,
  models: {
    'claude-opus-5': { input: 5, output: 25, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 },
    'claude-haiku-4-5': { input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1 },
  },
};

const usage = (o = {}) => ({
  input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, ...o,
});
let n = 0;
const asst = (requestId, u, { model = 'claude-opus-5', ts = '2026-10-01T12:00:00Z', content = [] } = {}) => ({
  type: 'assistant', uuid: `u${n++}`, requestId, timestamp: ts, sessionId: 's1',
  message: { id: `m-${requestId}`, model, usage: u, content },
});
const MAIN = { sessionId: 's1', agent: null };

test('streaming partials of one request count once, at their final output', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('r1', usage({ input_tokens: 1000, output_tokens: 4 })), MAIN);
  c.add(asst('r1', usage({ input_tokens: 1000, output_tokens: 400 })), MAIN);
  c.add(asst('r1', usage({ input_tokens: 1000, output_tokens: 400 })), MAIN);
  const r = c.report();
  assert.equal(r.totals.requests, 1);
  assert.equal(r.totals.tokens.input, 1000);
  assert.equal(r.totals.tokens.output, 400);
  // 1000 * 5/1e6 + 400 * 25/1e6
  assert.equal(r.totals.usd.toFixed(6), (0.005 + 0.01).toFixed(6));
});

test('5m and 1h cache writes are priced at their own rates', () => {
  const five = priceUsage(usage({ cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 0 } }), 'claude-opus-5', PRICES);
  const hour = priceUsage(usage({ cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1e6 } }), 'claude-opus-5', PRICES);
  assert.equal(five.usd, 6.25);
  assert.equal(hour.usd, 10);
});

test('a write with no tier split falls back to the 5m rate', () => {
  const r = priceUsage({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1e6 }, 'claude-opus-5', PRICES);
  assert.equal(r.usd, 6.25);
});

test('dated model ids resolve to their base price; unknown models are unpriced, never $0', () => {
  assert.equal(priceUsage(usage({ input_tokens: 1e6 }), 'claude-haiku-4-5-20251001', PRICES).usd, 1);
  const unknown = priceUsage(usage({ input_tokens: 1e6 }), 'claude-mystery-9', PRICES);
  assert.equal(unknown.usd, null);
  const c = createCollector({ prices: PRICES });
  c.add(asst('r9', usage({ input_tokens: 1e6 }), { model: 'claude-mystery-9' }), MAIN);
  const r = c.report();
  assert.equal(r.totals.usd, 0);
  assert.deepEqual(Object.keys(r.unpriced), ['claude-mystery-9']);
  assert.equal(r.unpriced['claude-mystery-9'].requests, 1);
});

test('<synthetic> messages are not requests', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('rs', usage({ input_tokens: 5 }), { model: '<synthetic>' }), MAIN);
  assert.equal(c.report().totals.requests, 0);
});

test('subagent cost lands on its agent type and its parent session, not the main thread', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('r1', usage({ input_tokens: 1e6 })), MAIN);
  const sub = { sessionId: 's1', agent: { id: 'a1', type: 'reviewer', model: 'opus' } };
  c.add(asst('r2', usage({ input_tokens: 2e6 })), sub);
  c.add(asst('r3', usage({ input_tokens: 2e6 })), { sessionId: 's1', agent: { id: 'a2', type: 'reviewer', model: 'opus' } });
  const r = c.report();
  assert.equal(r.agents.reviewer.runs, 2);
  assert.equal(r.agents.reviewer.requests, 2);
  assert.equal(r.agents.reviewer.usd, 20);
  const s = r.sessions.find((x) => x.sessionId === 's1');
  assert.equal(s.usd, 25);
  assert.equal(s.subagentUsd, 20);
});

test('context depth is input + cache read + cache write, peaked over the main thread only', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('r1', usage({ input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5,
    cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 0 } })), MAIN);
  c.add(asst('r2', usage({ input_tokens: 999999 })), { sessionId: 's1', agent: { id: 'a1', type: 'recon' } });
  const r = c.report();
  assert.equal(r.sessions[0].peakDepth, 115);
  assert.equal(r.days[0].peakDepth, 115);
});

test('since/until filter requests by their UTC day', () => {
  const c = createCollector({ prices: PRICES, since: '2026-10-02', until: '2026-10-02' });
  c.add(asst('r1', usage({ input_tokens: 1 }), { ts: '2026-10-01T23:59:59Z' }), MAIN);
  c.add(asst('r2', usage({ input_tokens: 1 }), { ts: '2026-10-02T00:00:00Z' }), MAIN);
  c.add(asst('r3', usage({ input_tokens: 1 }), { ts: '2026-10-03T00:00:00Z' }), MAIN);
  assert.equal(c.report().totals.requests, 1);
});

test('skill calls, slash commands and doc reads are counted once per tool_use id; installed-but-unused skills listed', () => {
  const c = createCollector({ prices: PRICES, installedSkills: ['plan', 'reflect', 'qa'], docPrefixes: ['code/docs/'] });
  const skill = { type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'plan' } };
  const read = { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'C:\\Users\\young\\code\\docs\\web\\TESTING-TRAPS.md' } };
  const other = { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: 'C:/elsewhere/x.md' } };
  const source = { type: 'tool_use', id: 't4', name: 'Read', input: { file_path: 'C:/Users/young/code/docs/tool.mjs' } };
  c.add(asst('r1', usage(), { content: [skill] }), MAIN);
  c.add(asst('r1', usage({ output_tokens: 9 }), { content: [skill] }), MAIN); // partial repeat
  c.add(asst('r2', usage(), { content: [read, other, source] }), MAIN);
  c.add({ type: 'user', uuid: 'x1', timestamp: '2026-10-01T12:00:00Z', message: { content: '<command-name>/reflect</command-name>\n<command-args></command-args>' } }, MAIN);
  const r = c.report();
  assert.deepEqual(r.skills, { plan: 1 });
  assert.deepEqual(r.slash, { reflect: 1 });
  assert.deepEqual(r.unusedSkills, ['qa']);
  assert.deepEqual(r.docs, { 'code/docs/web/TESTING-TRAPS.md': 1 });
});

// #64: skills carry disable-model-invocation and are reached by Reading their SKILL.md from the
// session-start index — a Read of skills/<name>/SKILL.md is an invocation, or every skill reads as dead.
test('a Read of skills/<name>/SKILL.md counts as that skill being invoked, once per tool_use id', () => {
  const c = createCollector({ prices: PRICES, installedSkills: ['plan', 'qa', 'reflect'] });
  const win = { type: 'tool_use', id: 'k1', name: 'Read', input: { file_path: 'C:\\Users\\young\\code\\claude-config\\skills\\qa\\SKILL.md' } };
  const junction = { type: 'tool_use', id: 'k2', name: 'Read', input: { file_path: '/home/u/.claude/skills/plan/SKILL.md' } };
  const sibling = { type: 'tool_use', id: 'k3', name: 'Read', input: { file_path: 'C:/x/skills/reflect/gotchas.md' } };
  c.add(asst('r1', usage(), { content: [win, junction, sibling] }), MAIN);
  c.add(asst('r1', usage({ output_tokens: 3 }), { content: [win] }), MAIN); // partial repeat
  const r = c.report();
  assert.deepEqual(r.skillReads, { qa: 1, plan: 1 });
  assert.deepEqual(r.unusedSkills, ['reflect']);
  assert.match(renderMarkdown(r, { top: 5 }), /\*\*SKILL\.md reads\*\*[\s\S]*\| qa \| 1 \|/);
});

test('a shell command naming skills/<name>/SKILL.md counts as reading that skill, once per skill per call', () => {
  const c = createCollector({ prices: PRICES, installedSkills: ['plan', 'qa', 'reflect', 'worktree'] });
  const cat = { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'cd ~/code/claude-config && cat skills/worktree/SKILL.md skills/plan/SKILL.md skills/plan/SKILL.md' } };
  const sed = { type: 'tool_use', id: 'c2', name: 'PowerShell', input: { command: 'Get-Content "C:\\Users\\y\\code\\claude-config\\skills\\qa\\SKILL.md"' } };
  const other = { type: 'tool_use', id: 'c3', name: 'Bash', input: { command: 'cat skills/INDEX.md; wc -c skills/reflect/gotchas.md; echo skills' } };
  c.add(asst('r1', usage(), { content: [cat, sed, other] }), MAIN);
  c.add(asst('r1', usage({ output_tokens: 2 }), { content: [cat] }), MAIN); // partial repeat
  const r = c.report();
  assert.deepEqual(r.skillReads, { worktree: 1, plan: 1, qa: 1 });
  assert.deepEqual(r.unusedSkills, ['reflect']);
});

test('hook block text parses to event, tool, hook script and reason', () => {
  const b = parseHookBlock('PreToolUse:Bash hook error: [node "C:/Users/young/code/claude-config/hooks/bash-guard.mjs"]: A pipe after a gate reports the pipe\'s exit code.\n');
  assert.deepEqual(b, { event: 'PreToolUse', tool: 'Bash', hook: 'bash-guard.mjs', reason: "A pipe after a gate reports the pipe's exit code." });
  assert.equal(parseHookBlock('plain tool error'), null);
});

test('hook blocks, stop-hook durations and attachment fires are tallied; replayed records count once', () => {
  const c = createCollector({ prices: PRICES });
  const block = { type: 'user', uuid: 'b1', timestamp: '2026-10-01T12:00:00Z', message: { content: [{ type: 'tool_result', is_error: true, tool_use_id: 'x',
    content: 'PreToolUse:Agent hook error: [node "C:/h/agent-model-guard.mjs"]: Agent dispatch omits model: and the type has no default' }] } };
  c.add(block, MAIN);
  c.add(block, MAIN); // same uuid replayed into a resumed session's file
  for (const [uuid, ms] of [['s1', 80], ['s2', 120]]) {
    c.add({ type: 'system', subtype: 'stop_hook_summary', uuid, timestamp: '2026-10-01T12:00:00Z',
      hookInfos: [{ command: 'node "C:/h/stop-reflect-gate.mjs"', durationMs: ms }, { command: 'callback' }] }, MAIN);
  }
  c.add({ type: 'attachment', uuid: 'a1', timestamp: '2026-10-01T12:00:00Z', attachment: { type: 'hook_success', hookName: 'SessionStart:startup', hookEvent: 'SessionStart' } }, MAIN);
  const r = c.report();
  assert.equal(r.hooks.blocks['agent-model-guard.mjs'].count, 1);
  assert.equal(r.hooks.timed['stop-reflect-gate.mjs'].fires, 2);
  assert.equal(r.hooks.timed['stop-reflect-gate.mjs'].p50, 80);
  assert.equal(r.hooks.timed['stop-reflect-gate.mjs'].p95, 120);
  assert.equal(r.hooks.fires['SessionStart:startup hook_success'], 1);
});

test('costState: Claude Code\'s own running total per transcript file (its latest), beside the computed $', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('r1', usage({ input_tokens: 1e6 })), MAIN);
  c.add({ type: 'cost-state', sessionId: 's1', totalCostUSD: 4 }, MAIN);
  c.add({ type: 'cost-state', sessionId: 's1', totalCostUSD: 5 }, MAIN);
  c.add({ type: 'cost-state', sessionId: 's9', totalCostUSD: 3 }, { sessionId: 's9', agent: null }); // no request: nothing to set beside
  c.add(asst('r8', usage({ input_tokens: 1e6 })), { sessionId: 's8', agent: null });
  c.add({ type: 'cost-state', sessionId: 's8', totalCostUSD: 0 }, { sessionId: 's8', agent: null }); // a zero total reports nothing
  const r = c.report();
  assert.equal(r.crossCheck, undefined);
  assert.deepEqual(r.costState, { files: 1, reportedUsd: 5, computedUsd: 5 });
});

test('the cost-state line states its wider scope and never sends you to prices.json (#116)', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('r1', usage({ input_tokens: 1e6 })), MAIN);
  c.add({ type: 'cost-state', sessionId: 's1', totalCostUSD: 10 }, MAIN);
  const md = renderMarkdown(c.report());
  assert.match(md, /cost-state \(1 transcripts\): computed \$5\.00 vs Claude Code's \$10\.00 \(Δ -50\.0%\)/);
  assert.match(md, /not a price check/);
  assert.doesNotMatch(md, /check prices\.json/);
});

// ---- per-model price check on cost-state's own tokens (#141) ----------------------

/** A cost-state record whose modelUsage is opus-5 at PRICES: 1M in + 1M out = $30 */
const costStateOf = (modelUsage, totalCostUSD = 1) => ({ type: 'cost-state', sessionId: 's1', totalCostUSD, modelUsage });
const mu = (o = {}) => ({ inputTokens: 1e6, outputTokens: 1e6, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 30, ...o });
const checkOf = (prices, record) => {
  const c = createCollector({ prices });
  c.add(asst('r1', usage({ input_tokens: 1 })), MAIN);
  c.add(record, MAIN);
  return c.report().priceCheck;
};

test('priceCheck: a model whose cost-state $ matches prices.json on its own tokens is ok', () => {
  const pc = checkOf(PRICES, costStateOf({ 'claude-opus-5': mu() }));
  assert.deepEqual(pc.models['claude-opus-5'], { files: 1, excepted: 0, band: 1, drift: [] });
});

test('priceCheck: a $ beyond the 1% tolerance is drift, one inside it is not', () => {
  const off = checkOf(PRICES, costStateOf({ 'claude-opus-5': mu({ costUSD: 33 }) })); // priced $30 vs $33: cost-state is 10% above
  assert.equal(off.models['claude-opus-5'].drift.length, 1);
  assert.ok(Math.abs(off.models['claude-opus-5'].drift[0] - 10) < 0.01, `${off.models['claude-opus-5'].drift}`);
  const near = checkOf(PRICES, costStateOf({ 'claude-opus-5': mu({ costUSD: 30.05 }) })); // +0.17%
  assert.deepEqual(near.models['claude-opus-5'].drift, []);
});

test('priceCheck: cache writes carry no tier in modelUsage, so $ between the all-5m and all-1h price is ok', () => {
  const w = { cacheCreationInputTokens: 1e6 }; // 5m $6.25, 1h $10 on top of $30
  const at = (costUSD) => checkOf(PRICES, costStateOf({ 'claude-opus-5': mu({ ...w, costUSD }) })).models['claude-opus-5'].drift;
  assert.deepEqual(at(36.25), []);
  assert.deepEqual(at(40), []);
  assert.deepEqual(at(38), []); // a mix
  assert.equal(at(41).length, 1); // above the 1h price
  assert.equal(at(35).length, 1); // below the 5m price
});

test('priceCheck: web searches are priced', () => {
  const pc = checkOf(PRICES, costStateOf({ 'claude-opus-5': mu({ webSearchRequests: 100, costUSD: 31 }) })); // 100 x $10/1k
  assert.deepEqual(pc.models['claude-opus-5'].drift, []);
});

test('priceCheck: a dated exception is reported as an exception, never as drift, and still catches other drift', () => {
  const ex = { price: { cacheRead: 1 }, since: '2026-10-12', waitsOn: 'Claude Code pricing cache reads at the published price' };
  const prices = { ...PRICES, models: { ...PRICES.models, 'claude-opus-5': { ...PRICES.models['claude-opus-5'], exception: ex } } };
  const read = { cacheReadInputTokens: 1e6 }; // published $0.50, Claude Code $1
  const pc = checkOf(prices, costStateOf({ 'claude-opus-5': mu({ ...read, costUSD: 31 }) }));
  assert.deepEqual(pc.models['claude-opus-5'], { files: 1, excepted: 1, band: 1, drift: [] });
  const published = checkOf(prices, costStateOf({ 'claude-opus-5': mu({ ...read, costUSD: 30.5 }) }));
  assert.deepEqual(published.models['claude-opus-5'], { files: 1, excepted: 0, band: 1, drift: [] });
  const other = checkOf(prices, costStateOf({ 'claude-opus-5': mu({ ...read, costUSD: 40 }) }));
  assert.equal(other.models['claude-opus-5'].drift.length, 1);
});

test('priceCheck: models with no price or no $ are skipped (the unpriced warning covers them)', () => {
  const pc = checkOf(PRICES, costStateOf({ 'claude-mystery-9': mu(), 'claude-opus-5': mu({ costUSD: 0 }) }));
  assert.deepEqual(pc.models, {});
});

test('priceCheck: renders drift as a warning and an exception as a dated exception', () => {
  const ex = { price: { cacheRead: 1 }, since: '2026-10-12', waitsOn: 'Claude Code correcting the cache-read price' };
  const prices = { ...PRICES, models: { ...PRICES.models, 'claude-opus-5': { ...PRICES.models['claude-opus-5'], exception: ex } } };
  const c = createCollector({ prices });
  c.add(asst('r1', usage({ input_tokens: 1 })), MAIN);
  c.add(costStateOf({ 'claude-opus-5': mu({ cacheReadInputTokens: 1e6, costUSD: 31 }), 'claude-haiku-4-5': mu({ costUSD: 99 }) }, 130), MAIN);
  const md = renderMarkdown(c.report());
  assert.match(md, /⚠ price drift claude-haiku-4-5: 1 of 1 cost-state files off by/);
  assert.match(md, /exception claude-opus-5 \(since 2026-10-12\): 1 of 1 cost-state files fit only cacheRead \$1 \(published cacheRead \$0\.5\); waits on Claude Code correcting the cache-read price/);
  assert.doesNotMatch(md, /drift claude-opus-5/);
});

test('priceCheck: a clean check renders one line', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('r1', usage({ input_tokens: 1 })), MAIN);
  c.add(costStateOf({ 'claude-opus-5': mu() }), MAIN);
  assert.match(renderMarkdown(c.report()), /price check: 1 model within [\d.]+% of cost-state on its own tokens \(1 of 1 model-files band-checked/);
});

// ---- point estimate from the transcript's own 5m/1h split --------------------------

/** One opus-5 request writing 1M at 5m and 1M at 1h (+1M input): $5 + $6.25 + $10 = $21.25; its band is $17.50-$25. */
const splitRequest = () => asst('r1', usage({ input_tokens: 1e6, cache_creation_input_tokens: 2e6, cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 1e6 } }));
const splitCheck = (costUSD) => {
  const c = createCollector({ prices: PRICES });
  c.add(splitRequest(), MAIN);
  c.add(costStateOf({ 'claude-opus-5': mu({ outputTokens: 0, cacheCreationInputTokens: 2e6, costUSD }) }), MAIN);
  return c.report().priceCheck.models['claude-opus-5'];
};

test('priceCheck: a uniform 10% repricing inside the 5m/1h band is drift once the file\'s own tier split prices it', () => {
  const exact = splitCheck(21.25);
  assert.deepEqual(exact, { files: 1, excepted: 0, band: 0, drift: [] });
  const off = splitCheck(21.25 * 1.1); // $23.375: inside the band, outside the point
  assert.equal(off.band, 0);
  assert.equal(off.drift.length, 1);
  assert.ok(Math.abs(off.drift[0] - 10) < 0.01, `${off.drift}`);
});

test('priceCheck: a file with no recorded writes for the model falls back to the band and says so', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('r1', usage({ input_tokens: 1 })), MAIN);
  c.add(costStateOf({ 'claude-opus-5': mu({ cacheCreationInputTokens: 1e6, costUSD: 38 }) }), MAIN); // between $36.25 and $40
  const m = c.report().priceCheck.models['claude-opus-5'];
  assert.deepEqual(m, { files: 1, excepted: 0, band: 1, drift: [] });
});

test('session titles come from custom-title over ai-title', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('r1', usage({ input_tokens: 1 })), MAIN);
  c.add({ type: 'ai-title', sessionId: 's1', aiTitle: 'auto' }, MAIN);
  c.add({ type: 'custom-title', sessionId: 's1', customTitle: 'claude-config-62' }, MAIN);
  c.add({ type: 'ai-title', sessionId: 's1', aiTitle: 'auto later' }, MAIN);
  assert.equal(c.report().sessions[0].title, 'claude-config-62');
});

test('sessions group by the charge key of their custom-title name across windows (bare and typed join); unnamed sessions stay out of the grouping', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('a1', usage({ input_tokens: 1e6 }), { ts: '2026-10-02T09:00:00Z' }), { sessionId: 'w1', agent: null });
  c.add({ type: 'custom-title', sessionId: 'w1', customTitle: 'claude-config-67' }, { sessionId: 'w1', agent: null });
  c.add(asst('a2', usage({ input_tokens: 2e6 }), { ts: '2026-10-04T09:00:00Z' }), { sessionId: 'w2', agent: null });
  c.add({ type: 'custom-title', sessionId: 'w2', customTitle: 'ticket-claude-config-67' }, { sessionId: 'w2', agent: null });
  c.add({ type: 'agent-name', sessionId: 'w3', agentName: 'auto-name' }, { sessionId: 'w3', agent: null });
  c.add({ type: 'ai-title', sessionId: 'w3', aiTitle: 'Auto title' }, { sessionId: 'w3', agent: null });
  c.add(asst('a3', usage({ input_tokens: 1e6 })), { sessionId: 'w3', agent: null });
  const r = c.report();
  assert.deepEqual(r.names, [{ name: 'issue_claude-config-67', windows: 2, requests: 2, usd: 15, subagentUsd: 0, first: '2026-10-02', last: '2026-10-04' }]);
  assert.match(renderMarkdown(r), /## Per charge[^\n]*\n\| charge \|[\s\S]*\| issue_claude-config-67 \| 2 \| 2026-10-02 \| 2026-10-04 \| 2 \| \$15\.00 \|/);
});

// ---- /rename windows (#115) ----------------------------------------------------

const title = (customTitle) => ({ type: 'custom-title', customTitle });
const said = (ts) => ({ type: 'assistant', timestamp: ts });
const typed = (ts) => ({ type: 'user', timestamp: ts });
const splitWindows = (recs) => {
  const split = windowSplitter();
  for (const rec of recs) split.push(rec);
  return split.windows();
};
const shape = (recs) => splitWindows(recs).map((w) => [w.name, w.first]);

test('splitWindows: each change of custom-title starts a window; a repeat title does not', () => {
  assert.deepEqual(shape([title('a'), said(), title('a'), said(), title('b'), said(), title('c'), said()]), [['a', 0], ['b', 4], ['c', 6]]);
  assert.deepEqual(shape([title('a'), said(), title('b'), said(), title('a'), said()]), [['a', 0], ['b', 2], ['a', 4]]);
});

test('splitWindows: records before the first title take that title', () => {
  assert.deepEqual(shape([typed(), said(), title('late'), said()]), [['late', 0]]);
});

test('splitWindows: a reply-less window merges forward, a run of them all the way; the final one stays', () => {
  // the carried-name prelude a /clear writes at the top of a new file
  assert.deepEqual(shape([title('old'), typed(), title('new'), said()]), [['new', 0]]);
  assert.deepEqual(shape([title('a'), title('b'), typed(), title('c'), said()]), [['c', 0]]);
  assert.deepEqual(shape([title('a'), said(), title('b'), typed()]), [['a', 0], ['b', 2]]);
});

test('splitWindows: no custom-title is one unnamed window; startedAt is the earliest stamp, a prelude\'s included', () => {
  assert.deepEqual(shape([typed(), said()]), [[undefined, 0]]);
  assert.deepEqual(shape([]), [[undefined, 0]]);
  const w = splitWindows([title('old'), typed('2026-10-01T10:00:00Z'), title('new'), said('2026-10-01T10:05:00Z'), title('x'), said('2026-10-01T11:00:00Z')]);
  assert.deepEqual(w.map((x) => [x.name, x.startedAt]), [['new', Date.parse('2026-10-01T10:00:00Z')], ['x', Date.parse('2026-10-01T11:00:00Z')]]);
});

const T = (m) => `2026-10-05T10:${String(m).padStart(2, '0')}:00Z`;
const jsonl = (...r) => r.map((x) => JSON.stringify(x)).join('\n') + '\n';

/** f: a late-titled a, a repeat a, then b and c mid-file; g: a carried-name prelude (b) then d;
 *  subagent x starts while b is live, subagent y has no timestamp. */
function windowFixture() {
  const root = tempDir('audit-win-');
  const proj = join(root, 'C--proj');
  mkdirSync(join(proj, 'f', 'subagents'), { recursive: true });
  writeFileSync(join(proj, 'f.jsonl'), jsonl(
    { type: 'user', uuid: 'f-u0', timestamp: T(0), message: { content: 'go' } },
    asst('f1', usage({ input_tokens: 1e6 }), { ts: T(1) }),
    title('a'), title('a'),
    asst('f2', usage({ input_tokens: 1e6 }), { ts: T(2) }),
    title('b'),
    { type: 'user', uuid: 'f-u1', timestamp: T(10), message: { content: 'next' } },
    asst('f3', usage({ input_tokens: 2e6 }), { ts: T(11) }),
    title('c'),
    asst('f4', usage({ input_tokens: 1e6 }), { ts: T(20) }),
    { type: 'cost-state', totalCostUSD: 27 },
  ));
  writeFileSync(join(proj, 'f', 'subagents', 'agent-x.jsonl'), jsonl(asst('x1', usage({ input_tokens: 2e5 }), { ts: T(12) })));
  writeFileSync(join(proj, 'f', 'subagents', 'agent-x.meta.json'), JSON.stringify({ agentType: 'recon' }));
  writeFileSync(join(proj, 'f', 'subagents', 'agent-y.jsonl'), jsonl({ ...asst('y1', usage({ input_tokens: 2e5 })), timestamp: undefined }));
  writeFileSync(join(proj, 'g.jsonl'), jsonl(
    title('b'),
    { type: 'user', uuid: 'g-u0', timestamp: T(30), message: { content: 'carried' } },
    title('d'),
    asst('g1', usage({ input_tokens: 1e6 }), { ts: T(31) }),
  ));
  writeFileSync(join(proj, 'h.jsonl'), jsonl({ type: 'ai-title', aiTitle: 'auto h' }, asst('h1', usage({ input_tokens: 1e6 }), { ts: T(40) })));
  return root;
}

async function auditRoot(root) {
  const c = createCollector({ prices: PRICES });
  for await (const { records } of transcriptWindows(root)) for await (const { rec, ctx } of records) c.add(rec, ctx);
  return c.report();
}

/** [file, window, name, record count] per window, sorted. */
async function windowShape(root) {
  const seen = [];
  for await (const { file, windows, records } of transcriptWindows(root)) {
    const n = new Map(windows.map((w) => [w, 0]));
    for await (const { ctx } of records) n.set(ctx, n.get(ctx) + 1);
    for (const [ctx, k] of n) seen.push([file.split(/[\\/]/).pop(), ctx.window, ctx.name, k]);
  }
  return seen.sort((x, y) => `${x[0]}${x[1]}`.localeCompare(`${y[0]}${y[1]}`));
}

test('transcriptWindows: one session row per window, titled by its name; subagents join the window live at their earliest stamp', async () => {
  const root = windowFixture();
  const r = await auditRoot(root);
  const rows = r.sessions.map((s) => [s.sessionId, s.title, s.requests, s.usd, s.subagentUsd]).sort((x, y) => x[0].localeCompare(y[0]));
  assert.deepEqual(rows, [
    ['f', 'a', 2, 10, 0],
    ['f#2', 'b', 2, 11, 1],
    ['f#3', 'c', 2, 6, 1],
    ['g', 'd', 1, 5, 0],
    ['h', 'auto h', 1, 5, 0],
  ]);
  assert.deepEqual(r.names.map((g) => [g.name, g.windows, g.requests, g.usd]).sort(), [['a', 1, 2, 10], ['b', 1, 2, 11], ['c', 1, 2, 6], ['d', 1, 1, 5]]);
  assert.deepEqual(r.time.names.map((g) => [g.name, g.windows]).sort(), [['a', 1], ['b', 1], ['c', 1], ['d', 1]]);
  assert.deepEqual(r.time.agentRuns.map((a) => [a.id, a.sessionId]), [['x', 'f#2']]);
  // cost-state stays per transcript file: f's reported total against the sum of its windows
  assert.deepEqual(r.costState, { files: 1, reportedUsd: 27, computedUsd: 27 });
});

test('transcriptWindows: ctx carries the window key and name; a subagent before every window joins the first, one stamped at a window\'s start joins it; one with no parent transcript stays unnamed', async () => {
  const root = windowFixture();
  mkdirSync(join(root, 'C--proj', 'orphan', 'subagents'), { recursive: true });
  writeFileSync(join(root, 'C--proj', 'orphan', 'subagents', 'agent-z.jsonl'), jsonl(asst('z1', usage(), { ts: T(50) })));
  writeFileSync(join(root, 'C--proj', 'f', 'subagents', 'agent-early.jsonl'), jsonl(asst('e1', usage(), { ts: '2026-10-05T09:59:00Z' })));
  writeFileSync(join(root, 'C--proj', 'f', 'subagents', 'agent-at.jsonl'), jsonl(asst('t1', usage(), { ts: T(10) }))); // b's first stamp
  assert.deepEqual(await windowShape(root), [
    ['agent-at.jsonl', 'f#2', 'b', 1],
    ['agent-early.jsonl', 'f', 'a', 1],
    ['agent-x.jsonl', 'f#2', 'b', 1],
    ['agent-y.jsonl', 'f#3', 'c', 1],
    ['agent-z.jsonl', 'orphan', undefined, 1],
    ['f.jsonl', 'f', 'a', 5],
    ['f.jsonl', 'f#2', 'b', 3],
    ['f.jsonl', 'f#3', 'c', 3],
    ['g.jsonl', 'g', 'd', 4],
    ['h.jsonl', 'h', undefined, 2],
  ]);
});

test('transcriptWindows: a resumed file\'s replayed records stay with the transcript that holds them first, out of its split and its records (strate parity)', async () => {
  const root = tempDir('audit-replay-');
  const proj = join(root, 'C--proj');
  mkdirSync(proj, { recursive: true });
  const original = [{ type: 'user', uuid: 'a-u0', timestamp: T(0), message: { content: 'go' } }, asst('a1', usage({ input_tokens: 1e6 }), { ts: T(1) })];
  writeFileSync(join(proj, 'a.jsonl'), jsonl(...original, title('a')));
  // the resume replays a's records (same uuids) under the carried name, then renames
  writeFileSync(join(proj, 'b.jsonl'), jsonl(...original, title('a'), title('b'),
    { type: 'user', uuid: 'b-u0', timestamp: T(10), message: { content: 'resumed' } }, asst('b1', usage({ input_tokens: 1e6 }), { ts: T(11) })));
  assert.deepEqual(await windowShape(root), [['a.jsonl', 'a', 'a', 3], ['b.jsonl', 'b', 'b', 4]]);
  const r = await auditRoot(root);
  assert.deepEqual(r.sessions.map((s) => [s.sessionId, s.title, s.requests]).sort(), [['a', 'a', 1], ['b', 'b', 1]]);
  assert.deepEqual(r.time.sessions.map((s) => [s.sessionId, s.wallMs / 60e3]).sort(), [['a', 1], ['b', 1]]);
});

test('transcriptWindows: a replay belongs to the original transcript whatever the files\' names sort to (#142)', async () => {
  // the original and its resume, written under names in both orders; the resume's replay
  // carries the original's records unchanged, so it is the file span that tells them apart
  const run = async (originalName, resumeName) => {
    const root = tempDir('audit-order-');
    const proj = join(root, 'C--proj');
    mkdirSync(proj, { recursive: true });
    const original = [{ type: 'user', uuid: 'o-u0', timestamp: T(0), message: { content: 'go' } }, asst('o1', usage({ input_tokens: 1e6 }), { ts: T(1) })];
    writeFileSync(join(proj, `${originalName}.jsonl`), jsonl(...original, title('one')));
    writeFileSync(join(proj, `${resumeName}.jsonl`), jsonl(...original, title('one'), title('two'),
      { type: 'user', uuid: 'r-u0', timestamp: T(10), message: { content: 'resumed' } }, asst('r1', usage({ input_tokens: 1e6 }), { ts: T(11) })));
    const r = await auditRoot(root);
    const wall = new Map(r.time.sessions.map((s) => [s.sessionId, s.wallMs / 60e3]));
    return {
      shape: (await windowShape(root)).map(([file, , name, n]) => [file.replace(`${originalName}.jsonl`, 'ORIGINAL').replace(`${resumeName}.jsonl`, 'RESUME'), name, n]).sort(),
      rows: r.sessions.map((s) => [s.title, s.requests, wall.get(s.sessionId)]).sort(),
    };
  };
  const originalFirst = await run('a', 'b');
  const resumeFirst = await run('b', 'a'); // the resume sorts first by name
  assert.deepEqual(originalFirst.shape, [['ORIGINAL', 'one', 3], ['RESUME', 'two', 4]]);
  assert.deepEqual(originalFirst.rows, [['one', 1, 1], ['two', 1, 1]]);
  assert.deepEqual(resumeFirst, originalFirst);
});

test('transcriptWindows: a uuid repeated within one file is read once, as a replay is', async () => {
  const root = tempDir('audit-repeat-');
  mkdirSync(join(root, 'C--proj'), { recursive: true });
  const said1 = asst('p1', usage({ input_tokens: 1e6 }), { ts: T(1) });
  writeFileSync(join(root, 'C--proj', 'p.jsonl'), jsonl({ type: 'user', uuid: 'p-u0', timestamp: T(0), message: { content: 'go' } }, said1, said1));
  assert.deepEqual(await windowShape(root), [['p.jsonl', 'p', undefined, 2]]);
});

test('transcriptWindows: a file removed between its split and its records yields no records instead of throwing', async () => {
  const root = tempDir('audit-gone-');
  mkdirSync(join(root, 'C--proj'), { recursive: true });
  const file = join(root, 'C--proj', 'q.jsonl');
  writeFileSync(file, jsonl(asst('q1', usage(), { ts: T(1) })));
  let n = 0;
  for await (const { records } of transcriptWindows(root)) {
    rmSync(file);
    for await (const _ of records) n++;
  }
  assert.equal(n, 0);
});

test('an empty custom-title is no name: it neither splits a window nor clears its name', () => {
  assert.deepEqual(shape([title('a'), said(), title(''), said()]), [['a', 0]]);
  const c = createCollector({ prices: PRICES });
  const ctx = { sessionId: 's1', agent: null, window: 's1', name: 'a' };
  feed(c, ctx, title('a'), asst('e1', usage({ input_tokens: 1e6 })), title(''), asst('e2', usage({ input_tokens: 1e6 })));
  const r = c.report();
  assert.deepEqual(r.sessions.map((s) => [s.sessionId, s.title]), [['s1', 'a']]);
  assert.deepEqual(r.names.map((g) => [g.name, g.windows, g.usd]), [['a', 1, 10]]);
});

test('walkTranscripts finds main sessions and subagents with their meta agentType', async () => {
  const root = tempDir('audit-');
  const proj = join(root, 'C--proj');
  mkdirSync(join(proj, 'sess-1', 'subagents'), { recursive: true });
  writeFileSync(join(proj, 'sess-1.jsonl'), `${JSON.stringify(asst('w1', usage({ input_tokens: 1 })))}\nnot json\n`);
  writeFileSync(join(proj, 'sess-1', 'subagents', 'agent-abc.jsonl'), `${JSON.stringify(asst('w2', usage({ input_tokens: 1 })))}\n`);
  writeFileSync(join(proj, 'sess-1', 'subagents', 'agent-abc.meta.json'), JSON.stringify({ agentType: 'recon', model: 'sonnet' }));
  const found = [];
  for await (const f of walkTranscripts(root)) found.push(f);
  found.sort((a, b) => a.file.localeCompare(b.file));
  assert.equal(found.length, 2);
  const sub = found.find((f) => f.ctx.agent);
  assert.deepEqual(sub.ctx, { sessionId: 'sess-1', agent: { id: 'abc', type: 'recon', model: 'sonnet' } });
  const main = found.find((f) => !f.ctx.agent);
  assert.deepEqual(main.ctx, { sessionId: 'sess-1', agent: null });
  const recs = [];
  for await (const r of readJsonl(main.file)) recs.push(r);
  assert.equal(recs.length, 1); // the malformed line is skipped
});

test('walkTranscripts carries a subagent\'s meta.json name, never one read off its agent id (#272)', async () => {
  const root = tempDir('audit-');
  const sub = join(root, 'C--proj', 'sess-1', 'subagents');
  mkdirSync(sub, { recursive: true });
  for (const id of ['a01d4ca6', 'aticket-repo-5-77ab']) writeFileSync(join(sub, `agent-${id}.jsonl`), `${JSON.stringify(asst('w', usage()))}\n`);
  writeFileSync(join(sub, 'agent-a01d4ca6.meta.json'), JSON.stringify({ agentType: 'implementer', model: 'opus', name: 'harness_repo_t5_impl' }));
  writeFileSync(join(sub, 'agent-aticket-repo-5-77ab.meta.json'), JSON.stringify({ agentType: 'reviewer' }));
  const agents = [];
  for await (const f of walkTranscripts(root)) agents.push(f.ctx.agent);
  assert.deepEqual(agents.sort((a, b) => a.id.localeCompare(b.id)), [
    { id: 'a01d4ca6', type: 'implementer', model: 'opus', name: 'harness_repo_t5_impl' },
    { id: 'aticket-repo-5-77ab', type: 'reviewer', model: undefined },
  ]);
});

test('walkTranscripts falls back to a meta.json description that parses to a non-bare form when there is no name (#318, #360)', async () => {
  const root = tempDir('audit-');
  const sub = join(root, 'C--proj', 'sess-1', 'subagents');
  mkdirSync(sub, { recursive: true });
  const metas = {
    d1: { description: 'harness_repo_t5_review-r5' },
    d2: { description: 'Fix the bug' },
    d3: { name: 'harness_repo_t1', description: 'harness_repo_t2' },
    d4: { description: 'impl_issue_repo-5' },
    d5: { description: 'ticket-repo-5-review' },
    d6: { description: 'repo-5' },
  };
  for (const [id, m] of Object.entries(metas)) {
    writeFileSync(join(sub, `agent-${id}.jsonl`), `${JSON.stringify(asst('w', usage()))}\n`);
    writeFileSync(join(sub, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'reviewer', ...m }));
  }
  const names = {};
  for await (const f of walkTranscripts(root)) names[f.ctx.agent.id] = f.ctx.agent.name;
  assert.deepEqual(names, { d1: 'harness_repo_t5_review-r5', d2: undefined, d3: 'harness_repo_t1', d4: 'impl_issue_repo-5', d5: 'ticket-repo-5-review', d6: undefined });
});

test('a named subagent\'s spend moves out of its window\'s name row into its own; the rows sum to the window (#272)', () => {
  const c = createCollector({ prices: PRICES });
  const win = { sessionId: 'w1', agent: null, window: 'w1', name: 'director-harness' };
  const sub = (id, name) => ({ sessionId: 'w1', window: 'w1', name: 'director-harness', agent: { id, type: 'implementer', ...(name && { name }) } });
  c.add({ type: 'custom-title', sessionId: 'w1', customTitle: 'director-harness' }, win);
  c.add(asst('m1', usage({ input_tokens: 1e6 })), win); // $5
  c.add(asst('u1', usage({ input_tokens: 1e6 })), sub('u')); // $5, unnamed: stays with the window
  c.add(asst('t1', usage({ input_tokens: 2e6 })), sub('t', 'harness_repo_e9_t5_impl')); // $10
  c.add(asst('t2', usage({ input_tokens: 1e6 })), sub('r', 'review_issue_repo-5')); // $5, the new grammar joins the tree name's charge
  c.add(asst('s1', usage({ input_tokens: 1e6 })), sub('s', 'director-harness')); // $5, named as its window: no move
  const r = c.report();
  assert.deepEqual(r.names.map((g) => [g.name, g.windows, g.requests, g.usd, g.subagentUsd]), [['topic_harness', 1, 3, 15, 10], ['issue_repo-5', 1, 2, 15, 15]]);
  const [w] = r.sessions;
  assert.deepEqual([w.usd, w.subagentUsd], [30, 25], 'the window row itself keeps its whole spend');
  assert.equal(r.names.reduce((a, g) => a + g.usd, 0), w.usd, 'the window\'s name row plus its named-subagent rows is the old window total');
  assert.deepEqual(r.time.names.map((g) => [g.name, g.usd]).sort(), [['issue_repo-5', 15], ['topic_harness', 15]]);
});

test('renderMarkdown prints every section header', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('r1', usage({ input_tokens: 1 })), MAIN);
  const md = renderMarkdown(c.report());
  for (const h of ['## Totals', '## Per day', '## Sessions', '## Per agent type', '## Invocations', '## Hooks']) assert.ok(md.includes(h), h);
});

// ---- time dimension (#97) ------------------------------------------------------

const BASE = Date.parse('2026-10-01T12:00:00Z');
const at = (s) => new Date(BASE + s * 1000).toISOString();
let tn = 0;
const human = (s, text = 'go') => ({ type: 'user', uuid: `h${tn++}`, timestamp: at(s), origin: { kind: 'human' }, message: { content: text } });
const say = (s, rid, content = [], stop = 'tool_use') => ({
  type: 'assistant', uuid: `a${tn++}`, requestId: rid, timestamp: at(s),
  message: { id: `m-${rid}`, model: 'claude-opus-5', stop_reason: stop, usage: usage({ output_tokens: 1 }), content },
});
const use = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
const result = (s, id, text = 'ok', isError = false) => ({
  type: 'user', uuid: `t${tn++}`, timestamp: at(s), message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: text }] },
});
const feed = (c, ctx, ...recs) => recs.forEach((r) => c.add(r, ctx));
const sec = (ms) => ms / 1000;

test('time: a turn splits into model, tools and waiting on the user, summing to active time', () => {
  const c = createCollector({ prices: PRICES });
  feed(c, MAIN,
    human(0),
    say(2, 'r1'), say(3, 'r1', [use('b1', 'Bash', { command: 'git status' })]),
    result(13, 'b1'),
    say(15, 'r2', [{ type: 'text', text: 'done' }], 'end_turn'),
    human(75));
  const s = c.report().time.sessions[0];
  assert.deepEqual([s.wallMs, s.activeMs, s.idleMs].map(sec), [75, 75, 0]);
  // model: prompt→r1 end (0–3) + result→r2 end (13–15); tools 3–13; user 15–75
  assert.deepEqual([s.modelMs, s.toolsMs, s.userMs, s.otherMs].map(sec), [5, 10, 60, 0]);
});

test('time: bookkeeping records between turn end and the prompt stay waiting on the user', () => {
  const c = createCollector({ prices: PRICES });
  feed(c, MAIN,
    human(0), say(5, 'r1', [], 'end_turn'),
    { type: 'system', subtype: 'away_summary', uuid: 'aw1', timestamp: at(185), content: 'recap' },
    { type: 'queue-operation', timestamp: at(300) },
    human(301));
  const s = c.report().time.sessions[0];
  assert.deepEqual([s.userMs, s.otherMs].map(sec), [296, 0]);
});

test('time: a task-notification wakes the session as other time, not as waiting on the user', () => {
  const c = createCollector({ prices: PRICES });
  feed(c, MAIN,
    human(0), say(5, 'r1', [], 'end_turn'),
    { type: 'user', uuid: 'tn1', timestamp: at(65), origin: { kind: 'task-notification' }, message: { content: '<task-notification>done</task-notification>' } },
    say(70, 'r2', [], 'end_turn'));
  const s = c.report().time.sessions[0];
  assert.deepEqual([s.modelMs, s.userMs, s.otherMs].map(sec), [10, 0, 60]);
});

test('time: a gap over the idle threshold is removed from active time, never from wall time', () => {
  const c = createCollector({ prices: PRICES }); // default threshold: 10 min
  feed(c, MAIN,
    human(0), say(5, 'r1', [], 'end_turn'),
    human(5 + 9 * 60), say(5 + 9 * 60 + 5, 'r2', [], 'end_turn'), // 9 min think: active
    human(5 + 9 * 60 + 5 + 30 * 60), say(5 + 9 * 60 + 5 + 30 * 60 + 5, 'r3', [], 'end_turn')); // 30 min away: idle
  const r = c.report();
  const s = r.time.sessions[0];
  assert.equal(r.time.idleGapMin, 10);
  assert.equal(sec(s.wallMs), 5 + 540 + 5 + 1800 + 5);
  assert.equal(sec(s.idleMs), 1800);
  assert.equal(sec(s.activeMs), 15 + 540);
  assert.equal(sec(s.userMs), 540);
  assert.equal(s.modelMs + s.toolsMs + s.userMs + s.otherMs, s.activeMs);
});

test('a resumed subagent run has one peak context (largest single request), beside its cumulative tokens', () => {
  const c = createCollector({ prices: PRICES });
  const sub = { sessionId: 's1', agent: { id: 'p1', type: 'recon' } };
  const req = (id, ts, u) => c.add(asst(id, usage({ ...u, cache_creation: { ephemeral_5m_input_tokens: u.cache_creation_input_tokens, ephemeral_1h_input_tokens: 0 } }), { ts }), sub);
  // burst one, then a resume hours later; request r2 streams in two records (counts once)
  req('r1', '2026-10-01T12:00:00Z', { input_tokens: 10e3, cache_read_input_tokens: 80e3, cache_creation_input_tokens: 10e3, output_tokens: 5 });
  req('r2', '2026-10-01T12:01:00Z', { input_tokens: 20e3, cache_read_input_tokens: 100e3, cache_creation_input_tokens: 30e3, output_tokens: 1 });
  req('r2', '2026-10-01T12:01:00Z', { input_tokens: 20e3, cache_read_input_tokens: 100e3, cache_creation_input_tokens: 30e3, output_tokens: 9 });
  req('r3', '2026-10-01T18:00:00Z', { input_tokens: 5e3, cache_read_input_tokens: 110e3, cache_creation_input_tokens: 5e3, output_tokens: 2 });
  req('r4', '2026-10-01T18:01:00Z', { input_tokens: 5e3, cache_read_input_tokens: 80e3, cache_creation_input_tokens: 5e3, output_tokens: 3 });
  const [run] = c.report().time.agentRuns;
  assert.equal(run.peak, 150e3, 'the largest one request (20k + 100k + 30k), not a sum across resumes');
  assert.equal(run.tokens, 100e3 + 5 + 150e3 + 9 + 120e3 + 2 + 90e3 + 3, 'cumulative: every request once, inputs and outputs');
  assert.notEqual(run.peak, run.tokens);
  assert.match(renderMarkdown(c.report(), { top: 5 }), /\| recon \|[^\n]*\| 150k \| 460k \|/, 'the slowest-runs table shows the peak');
});

test('runs over the hard line are listed whole, with counts, beyond the slowest-runs top-N', () => {
  const c = createCollector({ prices: PRICES });
  const one = (id, name, type, peak) => c.add(asst('r-' + id, usage({ input_tokens: peak, output_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } }), { ts: '2026-11-02T10:00:00Z' }), { sessionId: 's1', agent: { id, type, name } });
  one('a', 'big-run', 'implementer', 210e3);
  one('b', 'mid-run', 'recon', 160e3);
  one('c', 'small-run', 'reviewer', 40e3);
  const r = c.report().time.overLine;
  assert.deepEqual([r.hard, r.soft, r.total, r.over, r.overSoft], [200e3, 150e3, 3, 1, 2]);
  assert.deepEqual(r.runs.map((x) => [x.name, x.type, x.first, x.peak, x.tokens]), [['big-run', 'implementer', '2026-11-02', 210e3, 210e3 + 1]]);
  assert.ok(r.runs[0].usd > 0);
  const md = renderMarkdown(c.report(), { top: 1 });
  assert.match(md, /1 of 3 runs over 200k; 2 over the 150k soft line/);
  assert.match(md, /\| big-run \| implementer \| 2026-11-02 \| 210k \| 210k \| \$/);
  assert.doesNotMatch(md, /mid-run|small-run/);
});

test('a run resumed under a second main session is one run over the line, not two', () => {
  const c = createCollector({ prices: PRICES });
  const big = (sessionId, rid, peak) => c.add(asst(rid, usage({ input_tokens: peak, output_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } }), { ts: '2026-11-02T10:00:00Z' }), { sessionId, agent: { id: 'same', type: 'recon', name: 'resumed' } });
  big('sA', 'r1', 210e3);
  big('sB', 'r2', 220e3);
  const r = c.report().time.overLine;
  assert.deepEqual([r.total, r.over, r.runs.length, r.runs[0].peak], [1, 1, 1, 220e3]);
  assert.match(renderMarkdown(c.report(), { top: 5 }), /1 of 1 runs over 200k/);
});

test('the budget lines are inclusive, like the hook: exactly 200k is over, exactly 150k is soft', () => {
  const c = createCollector({ prices: PRICES });
  const one = (id, peak) => c.add(asst('r-' + id, usage({ input_tokens: peak, output_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } }), { ts: '2026-11-02T10:00:00Z' }), { sessionId: 's1', agent: { id, type: 'recon' } });
  one('hard', 200e3);
  one('soft', 150e3);
  one('below', 149999);
  const r = c.report().time.overLine;
  assert.deepEqual([r.total, r.over, r.overSoft], [3, 1, 2]);
  assert.equal(r.runs[0].peak, 200e3);
});

test('no run over the hard line: one line saying so', () => {
  const c = createCollector({ prices: PRICES });
  c.add(asst('r1', usage({ input_tokens: 160e3, output_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } }), { ts: '2026-11-02T10:00:00Z' }), { sessionId: 's1', agent: { id: 'm', type: 'recon' } });
  const r = c.report().time.overLine;
  assert.deepEqual([r.over, r.runs.length, r.total, r.overSoft], [0, 0, 1, 1]);
  assert.match(renderMarkdown(c.report(), { top: 5 }), /No run over 200k \(0 of 1; 1 over the 150k soft line\)\./);
});

test('time: parallel subagents count once toward session time, each toward its own run', () => {
  const c = createCollector({ prices: PRICES, idleGapMin: 0.5 }); // 30 s: main alone would idle out
  feed(c, MAIN,
    human(0),
    say(2, 'r1', [use('g1', 'Agent', { subagent_type: 'recon' })]),
    say(3, 'r1', [use('g2', 'Agent', { subagent_type: 'recon' })]),
    result(63, 'g1'), result(93, 'g2'),
    say(95, 'r2', [], 'end_turn'));
  const sub = (id) => ({ sessionId: 's1', agent: { id, type: 'recon' } });
  for (const s of [4, 24, 44, 62]) c.add(say(s, `p${s}`), sub('p1'));
  for (const s of [4, 24, 44, 64, 84, 92]) c.add(say(s, `q${s}`), sub('p2'));
  const t = c.report().time;
  const s = t.sessions[0];
  assert.equal(sec(s.idleMs), 0, 'subagent activity keeps the parent session active');
  assert.equal(sec(s.wallMs), 95);
  assert.equal(sec(s.toolsMs), 93 - 3, 'overlapping Agent calls are one span, not 60 s + 91 s');
  assert.equal(sec(s.modelMs), 3 + 2);
  assert.deepEqual(t.agentRuns.map((x) => [x.id, sec(x.wallMs)]).sort(), [['p1', 58], ['p2', 88]]);
  assert.equal(sec(t.agents.recon.wallMs), 58 + 88);
  assert.equal(t.agents.recon.runs, 2);
});

test('time: a hook block and a failed call are charged piecewise up to the successful retry', () => {
  const c = createCollector({ prices: PRICES });
  const blockText = 'PreToolUse:Bash hook error: [node "C:/h/bash-guard.mjs"]: A pipe after a gate reports the pipe\'s exit code.';
  feed(c, MAIN,
    human(0),
    say(10, 'r1', [use('b1', 'Bash', { command: 'node --test x | tail' })]), result(10, 'b1', blockText, true),
    say(40, 'r2', [use('b2', 'Bash', { command: 'node --test x' })]), result(41, 'b2', 'Exit code 1\nfail', true),
    say(70, 'r3', [use('b3', 'Bash', { command: 'node --test x' })]), result(71, 'b3', 'ok'),
    say(72, 'r4', [use('e1', 'Edit', { file_path: 'a' })]),
    result(72, 'e1', 'PreToolUse:Edit hook error: [node "C:/h/main-guard.mjs"]: main checkout', true),
    say(80, 'r5', [], 'end_turn'));
  const { blocks, errors } = c.report().time.retry;
  assert.deepEqual(blocks['bash-guard.mjs'], { count: 1, retried: 1, unresolved: 0, ms: 30000,
    reasons: { "A pipe after a gate reports the pipe's exit code.": { count: 1, ms: 30000 } } });
  assert.deepEqual(errors.Bash, { count: 1, retried: 1, unresolved: 0, ms: 30000, reasons: { 'Exit code 1': { count: 1, ms: 30000 } } });
  assert.deepEqual(blocks['main-guard.mjs'], { count: 1, retried: 0, unresolved: 1, ms: 0, reasons: { 'main checkout': { count: 1, ms: 0 } } });
});

test('time: non-hook gates are blocks by gate name; a declined question is not a retry', () => {
  const c = createCollector({ prices: PRICES });
  feed(c, MAIN,
    human(0),
    say(1, 'r1', [use('q1', 'AskUserQuestion')]), result(5, 'q1', "The user doesn't want to proceed with this tool use.", true),
    say(6, 'r2', [use('q2', 'AskUserQuestion')]), result(9, 'q2'),
    say(10, 'r3', [use('b1', 'Bash', { command: 'git push' })]),
    result(11, 'b1', 'Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Git Push]. If you have other tasks…', true),
    say(12, 'r4', [use('b2', 'Bash', { command: 'cd x' })]),
    result(12, 'b2', '<tool_use_error>This session is isolated in the worktree C:\\w, but this command is too complex to verify. Refusing.</tool_use_error>', true),
    say(20, 'r5', [use('b3', 'Bash', { command: 'git status' })]), result(21, 'b3'),
    say(22, 'r6', [], 'end_turn'));
  const { blocks, errors } = c.report().time.retry;
  assert.deepEqual(Object.keys(blocks).sort(), ['auto-mode classifier', 'worktree isolation']);
  assert.equal(blocks['auto-mode classifier'].ms, 2000);
  assert.deepEqual(Object.keys(blocks['auto-mode classifier'].reasons), ['[Git Push]']);
  assert.deepEqual(Object.keys(blocks['worktree isolation'].reasons), ['this command is too complex to verify']);
  assert.equal(blocks['worktree isolation'].ms, 8000);
  assert.deepEqual(errors, {});
});

test('time: retry cost excludes an idle gap between the block and the retry', () => {
  const c = createCollector({ prices: PRICES });
  const blockText = 'PreToolUse:Bash hook error: [node "C:/h/bash-guard.mjs"]: nope';
  feed(c, MAIN,
    human(0),
    say(10, 'r1', [use('b1', 'Bash', { command: 'x' })]), result(10, 'b1', blockText, true),
    say(20, 'r2', [], 'end_turn'),
    human(20 + 3600),
    say(3630, 'r3', [use('b2', 'Bash', { command: 'y' })]), result(3631, 'b2'));
  assert.equal(c.report().time.retry.blocks['bash-guard.mjs'].ms, (3630 - 10 - 3600) * 1000);
});

test('time: tool latency by tool and by command head; AskUserQuestion is user time, not tool latency', () => {
  const c = createCollector({ prices: PRICES });
  feed(c, MAIN,
    human(0),
    say(1, 'r1', [use('q1', 'AskUserQuestion')]), result(61, 'q1'),
    say(62, 'r2', [use('b1', 'Bash', { command: 'cd /x && git -C repo status --short' })]), result(64, 'b1'),
    say(65, 'r3', [use('b2', 'Bash', { command: 'git status' })]), result(69, 'b2'),
    say(70, 'r4', [use('m1', 'mcp__claude-in-chrome__navigate')]), result(73, 'm1'),
    say(74, 'r5', [], 'end_turn'));
  const t = c.report().time;
  assert.equal(t.tools.AskUserQuestion, undefined);
  assert.deepEqual(t.tools.Bash, { calls: 2, p50: 2000, p95: 4000, totalMs: 6000 });
  assert.deepEqual(t.commands['git status'], { calls: 2, p50: 2000, p95: 4000, totalMs: 6000 });
  assert.equal(t.tools['mcp__claude-in-chrome__navigate'].p50, 3000);
  assert.equal(sec(t.sessions[0].userMs), 60);
});

test('commandHead keeps the program and its subcommand, dropping cd prefixes, env and flags', () => {
  assert.equal(commandHead('cd C:/x && git -C repo log --oneline'), 'git log');
  assert.equal(commandHead('FOO=1 node "C:/a/scripts/audit.mjs" --json'), 'node audit.mjs');
  assert.equal(commandHead('ls -la'), 'ls');
  assert.equal(commandHead('Get-ChildItem -Recurse'), 'Get-ChildItem');
  assert.equal(commandHead('export PATH=/x:$PATH; pnpm test'), 'pnpm test');
  assert.equal(commandHead('cd ~/code\nnode --test a.mjs'), 'node a.mjs');
  assert.equal(commandHead('check() {\n  rg foo\n}'), 'rg');
  assert.equal(commandHead('check() {\n  out=$(nslookup -type=NS \\\n  x.com)\n}'), 'nslookup');
  assert.equal(commandHead('# note\nls'), 'ls');
  assert.equal(commandHead('cd x'), '?');
  assert.equal(commandHead(''), '?');
});

test('time: replayed records in a resumed session\'s file are timed once', () => {
  const c = createCollector({ prices: PRICES });
  const recs = [human(0), say(5, 'r1', [], 'end_turn')];
  feed(c, MAIN, ...recs);
  feed(c, { sessionId: 's2', agent: null }, ...recs, human(100), say(110, 'r2', [], 'end_turn'));
  const t = c.report().time;
  assert.deepEqual(t.sessions.map((s) => [s.sessionId, sec(s.wallMs)]).sort(), [['s1', 5], ['s2', 10]]);
});

test('inline: main-session Edit/Write calls vs Agent dispatches, with the longest no-dispatch run of files (#99)', () => {
  const c = createCollector({ prices: PRICES });
  feed(c, MAIN,
    human(0),
    say(1, 'r1', [use('e1', 'Edit', { file_path: 'a' }), use('e2', 'Edit', { file_path: 'b' }), use('w1', 'Write', { file_path: 'a' })]),
    say(2, 'r2', [use('g1', 'Agent', { subagent_type: 'implementer' })]),
    say(3, 'r3', [use('e3', 'Edit', { file_path: 'c' }), use('n1', 'NotebookEdit', { notebook_path: 'd.ipynb' })]),
    say(4, 'r4', [], 'end_turn'));
  c.add(say(2.5, 'x1', [use('e9', 'Edit', { file_path: 'z' })]), { sessionId: 's1', agent: { id: 'p1', type: 'implementer' } });
  const r = c.report();
  assert.deepEqual(r.inline, [{ sessionId: 's1', title: '', edits: 5, editFiles: 4, dispatches: 1, longestRun: 2 }]);
  assert.match(renderMarkdown(r), /## Inline edits vs dispatches[\s\S]*\| s1 \| 5 \| 4 \| 1 \| 2 \|/);
});

test('time: per-day and per-name rows split at UTC midnight and sum every window of the name', () => {
  const c = createCollector({ prices: PRICES });
  const w = (sessionId) => ({ sessionId, agent: null });
  const mid = (Date.parse('2026-10-02T00:00:00Z') - BASE) / 1000;
  feed(c, w('w1'), human(mid - 60), say(mid + 60, 'n1', [], 'end_turn'), { type: 'custom-title', sessionId: 'w1', customTitle: 'repo-5' });
  feed(c, w('w2'), human(mid + 3600), say(mid + 3630, 'n2', [], 'end_turn'), { type: 'custom-title', sessionId: 'w2', customTitle: 'repo-5' });
  const r = c.report();
  const t = r.time;
  assert.deepEqual(t.days.map((d) => [d.day, sec(d.activeMs)]), [['2026-10-01', 60], ['2026-10-02', 90]]);
  assert.deepEqual(t.names.map((g) => [g.name, g.windows, sec(g.activeMs), sec(g.wallMs)]), [['issue_repo-5', 2, 150, 150]]);
  assert.equal(sec(t.totals.activeMs), 150);
  const md = renderMarkdown(r);
  for (const h of ['## Time', '**Per day**', '**Per charge**', '**Agent time**', '**Tool latency**', '**Retry and block cost**']) assert.ok(md.includes(h), h);
  assert.match(md, /idle gaps over 10 min removed/);
});

test('time: windows tile their file; a subagent outliving its window keeps the parent\'s wait across a rename active (#115)', () => {
  const c = createCollector({ prices: PRICES, idleGapMin: 0.5 }); // 30 s: the parent alone would idle out
  const one = { sessionId: 's1', agent: null, window: 's1', name: 'one' };
  const two = { sessionId: 's1', agent: null, window: 's1#2', name: 'two' };
  feed(c, one, title('one'), human(0), say(2, 'r1', [use('g1', 'Agent', { subagent_type: 'recon' })]), say(3, 'r1b', [], 'end_turn'));
  feed(c, two, title('two'), human(10), say(12, 'r3', [], 'end_turn'),
    { type: 'user', uuid: 'tn9', timestamp: at(93), origin: { kind: 'task-notification' }, message: { content: '<task-notification>done</task-notification>' } },
    say(95, 'r4', [], 'end_turn'));
  // dispatched in one, still running long after two began
  for (const s of [4, 24, 44, 64, 84, 92]) c.add(say(s, `p${s}`), { sessionId: 's1', agent: { id: 'p1', type: 'recon' }, window: 's1', name: 'one' });
  const t = c.report().time;
  const rows = t.sessions.map((s) => [s.sessionId, ...[s.wallMs, s.idleMs, s.modelMs, s.userMs, s.otherMs].map(sec)]).sort((x, y) => x[0].localeCompare(y[0]));
  assert.deepEqual(rows, [['s1', 10, 0, 3, 7, 0], ['s1#2', 85, 0, 4, 0, 81]]);
  assert.equal(sec(t.totals.wallMs), 95, 'the windows tile the file: no overlap, no gap');
  assert.deepEqual(t.names.map((g) => [g.name, sec(g.wallMs)]).sort(), [['one', 10], ['two', 85]]);
  assert.deepEqual(t.agentRuns.map((a) => [a.id, a.sessionId]), [['p1', 's1']]);
});

test('time: a named subagent gets its own per-name row, timed from its own records (#272)', () => {
  const c = createCollector({ prices: PRICES });
  const win = { sessionId: 'w1', agent: null, window: 'w1', name: 'director-harness' };
  const sub = { sessionId: 'w1', window: 'w1', name: 'director-harness', agent: { id: 'x1', type: 'implementer', name: 'harness_repo_t5_impl' } };
  feed(c, win, title('director-harness'), human(0), say(1, 'r1', [use('g1', 'Agent')]), say(100, 'r2', [], 'end_turn'));
  feed(c, sub, say(10, 'p1', [use('b1', 'Bash')]), result(20, 'b1'), say(25, 'p2', [], 'end_turn'));
  const t = c.report().time;
  const rows = Object.fromEntries(t.names.map((g) => [g.name, [g.windows, sec(g.wallMs), sec(g.activeMs), sec(g.modelMs), sec(g.toolsMs)]]));
  assert.deepEqual(rows['issue_repo-5'], [1, 15, 15, 5, 10]);
  assert.deepEqual(rows['topic_harness'].slice(0, 2), [1, 100], 'the window keeps its own wall time');
});

test('time: a named run\'s wait on a prompt in its own transcript counts as other, not user time (#272)', () => {
  const c = createCollector({ prices: PRICES });
  const sub = { sessionId: 'w1', window: 'w1', name: 'director-harness', agent: { id: 'x1', type: 'implementer', name: 'harness_repo_t5_impl' } };
  feed(c, { sessionId: 'w1', agent: null, window: 'w1', name: 'director-harness' }, title('director-harness'), human(0), say(1, 'r1', [], 'end_turn'));
  feed(c, sub, say(10, 'p1', [], 'end_turn'), human(20), say(25, 'p2', [], 'end_turn'));
  const row = c.report().time.names.find((g) => g.name === 'issue_repo-5');
  assert.deepEqual([row.wallMs, row.modelMs, row.userMs, row.otherMs].map(sec), [15, 5, 0, 10]);
});

test('time: a timeOnly window feeds its file\'s idle detection but reports nothing', () => {
  const c = createCollector({ prices: PRICES, idleGapMin: 0.5 });
  const one = { sessionId: 's1', agent: null, window: 's1', name: 'one', timeOnly: true };
  const two = { sessionId: 's1', agent: null, window: 's1#2', name: 'two' };
  feed(c, one, human(0), say(2, 'r1', [use('g1', 'Agent'), use('e1', 'Edit', { file_path: 'a' })]), result(3, 'e1'));
  feed(c, two, human(10), say(12, 'r3', [], 'end_turn'), human(95), say(96, 'r4', [], 'end_turn'));
  for (const s of [4, 30, 60, 90]) c.add(say(s, `p${s}`), { sessionId: 's1', agent: { id: 'p1', type: 'recon' }, window: 's1', name: 'one', timeOnly: true });
  const r = c.report();
  assert.deepEqual(r.time.sessions.map((s) => [s.sessionId, sec(s.wallMs), sec(s.idleMs)]), [['s1#2', 86, 0]]);
  assert.deepEqual([r.totals.requests, r.time.agentRuns.length, r.inline.length, Object.keys(r.time.tools)], [2, 0, 0, []]);
});

test('time: a window whose first stamp runs back before the previous window\'s start begins at its first stamp after it (#115)', () => {
  const c = createCollector({ prices: PRICES });
  const one = { sessionId: 's1', agent: null, window: 's1', name: 'one' };
  const two = { sessionId: 's1', agent: null, window: 's1#2', name: 'two' };
  feed(c, one, human(10), say(20, 'r1', [], 'end_turn'));
  // two's first record carries an earlier stamp: stamps run backwards in real files
  feed(c, two, { type: 'system', subtype: 'informational', uuid: 'late1', timestamp: at(5) }, human(30), say(40, 'r2', [], 'end_turn'));
  const t = c.report().time;
  assert.deepEqual(t.sessions.map((s) => [s.sessionId, sec(s.wallMs)]).sort((x, y) => x[0].localeCompare(y[0])), [['s1', 25], ['s1#2', 10]]);
  assert.equal(sec(t.totals.wallMs), 35, 'the windows still tile the file');
});

test('time: a window whose every stamp runs back before the previous start is empty; the window before it runs on to the next start', () => {
  const c = createCollector({ prices: PRICES });
  const w = (window) => ({ sessionId: 's1', agent: null, window });
  const sys = (s) => ({ type: 'system', subtype: 'informational', uuid: `y${tn++}`, timestamp: at(s) });
  feed(c, w('s1'), human(10), say(20, 'r1', [], 'end_turn'));
  feed(c, w('s1#2'), sys(5), sys(6));
  feed(c, w('s1#3'), human(30), say(40, 'r3', [], 'end_turn'));
  const t = c.report().time;
  assert.deepEqual(t.sessions.map((s) => [s.sessionId, sec(s.wallMs)]).sort((x, y) => x[0].localeCompare(y[0])), [['s1', 25], ['s1#2', 0], ['s1#3', 10]]);
  assert.equal(sec(t.totals.wallMs), 35);
});

test('time: a replayed record never starts a window; the window starts at its first record timed here', () => {
  const c = createCollector({ prices: PRICES });
  const w = (window) => ({ sessionId: 's1', agent: null, window });
  const old = human(25);
  c.add(old, { sessionId: 's0', agent: null }); // timed in the file that holds it first
  feed(c, w('s1'), human(10), say(20, 'r1', [], 'end_turn'));
  feed(c, w('s1#2'), old, human(30), say(40, 'r2', [], 'end_turn'));
  const rows = c.report().time.sessions.filter((s) => s.sessionId.startsWith('s1'));
  assert.deepEqual(rows.map((s) => [s.sessionId, sec(s.wallMs)]).sort((x, y) => x[0].localeCompare(y[0])), [['s1', 20], ['s1#2', 10]]);
});

test('time: a failure retried in a timeOnly window counts as retried, as in the whole-root run; the timeOnly failure is not counted', () => {
  const c = createCollector({ prices: PRICES });
  const one = { sessionId: 's1', agent: null, window: 's1', name: 'one' };
  const two = { sessionId: 's1', agent: null, window: 's1#2', name: 'two', timeOnly: true };
  feed(c, one, human(0), say(10, 'r1', [use('b1', 'Bash', { command: 'x' })]), result(11, 'b1', 'Exit code 1\nboom', true));
  feed(c, two, human(20), say(30, 'r2', [use('b2', 'Bash', { command: 'x' })]), result(31, 'b2', 'Exit code 2\nagain', true),
    say(40, 'r3', [use('b3', 'Bash', { command: 'x' })]), result(41, 'b3'));
  const { errors } = c.report().time.retry;
  assert.deepEqual(errors, { Bash: { count: 1, retried: 1, unresolved: 0, ms: 20000, reasons: { 'Exit code 1': { count: 1, ms: 20000 } } } });
});

test('walkTranscripts skips an unreadable directory and keeps walking', async () => {
  const root = tempDir('wt-bad-');
  mkdirSync(join(root, 'a-proj', 'sess'), { recursive: true });
  writeFileSync(join(root, 'a-proj', 'sess', 'subagents'), 'not a dir');
  mkdirSync(join(root, 'b-proj'));
  writeFileSync(join(root, 'b-proj', 's.jsonl'), '{}\n');
  const found = [];
  for await (const f of walkTranscripts(root)) found.push(f.file);
  assert.deepEqual(found, [join(root, 'b-proj', 's.jsonl')]);
});

test('walkTranscripts follows a symlinked project directory', async (t) => {
  const root = tempDir('wt-link-');
  const real = tempDir('wt-real-');
  writeFileSync(join(real, 's.jsonl'), '{}\n');
  try {
    symlinkSync(real, join(root, 'linked'), 'junction');
  } catch {
    t.skip('cannot create a link here');
    return;
  }
  const found = [];
  for await (const f of walkTranscripts(root)) found.push(f.file);
  assert.deepEqual(found, [join(root, 'linked', 's.jsonl')]);
});

// ---- type × model × effort (#113) ----------------------------------------------

const sub = (id, type = 'reviewer') => ({ sessionId: 's1', agent: { id, type } });
const reqAt = (requestId, model, effort) => ({ ...asst(requestId, usage({ input_tokens: 1e6 }), { model }), ...(effort && { effort }) });

function mixFixture() {
  const c = createCollector({ prices: PRICES });
  c.add(reqAt('a1-1', 'claude-opus-5', 'high'), sub('a1'));
  c.add(reqAt('a1-2', 'claude-opus-5', 'high'), sub('a1'));
  c.add(reqAt('a2-1', 'claude-opus-5', 'medium'), sub('a2'));
  // Haiku 4.5 records carry no effort field: the setting is unknown, not a default
  c.add(reqAt('a3-1', 'claude-haiku-4-5', undefined), sub('a3'));
  // a run that changed effort mid-way is one run, filed under the setting most of its requests used
  c.add(reqAt('a4-1', 'claude-opus-5', 'high'), sub('a4'));
  c.add(reqAt('a4-2', 'claude-opus-5', 'high'), sub('a4'));
  c.add(reqAt('a4-3', 'claude-opus-5', 'medium'), sub('a4'));
  c.add(reqAt('i1-1', 'claude-opus-5', 'medium'), sub('i1', 'implementer'));
  // the main thread is no agent type
  c.add(reqAt('m1', 'claude-opus-5', 'high'), MAIN);
  return c.report();
}

test('agentMix: $ and runs per agent type × model × effort, each run filed whole under its main setting', () => {
  const rows = mixFixture().agentMix.map(({ type, model, effort, runs, mixedRuns, requests, usd }) => [type, model, effort, runs, mixedRuns, requests, usd]);
  assert.deepEqual(rows, [
    ['implementer', 'claude-opus-5', 'medium', 1, 0, 1, 5],
    ['reviewer', 'claude-opus-5', 'high', 2, 1, 5, 25],
    ['reviewer', 'claude-opus-5', 'medium', 1, 0, 1, 5],
    ['reviewer', 'claude-haiku-4-5', null, 1, 0, 1, 1],
  ]);
});

test('agentMix: the rows of a type add up to its per-type runs and $', () => {
  const r = mixFixture();
  const rev = r.agentMix.filter((m) => m.type === 'reviewer');
  assert.equal(rev.reduce((a, m) => a + m.runs, 0), r.agents.reviewer.runs);
  assert.equal(rev.reduce((a, m) => a + m.usd, 0), r.agents.reviewer.usd);
});

test('agentMix: a run split evenly between two settings is filed under the costlier one', () => {
  const c = createCollector({ prices: PRICES });
  c.add(reqAt('t1', 'claude-haiku-4-5', 'high'), sub('t'));
  c.add(reqAt('t2', 'claude-opus-5', 'medium'), sub('t'));
  const rows = c.report().agentMix.map(({ model, effort, runs, mixedRuns, usd }) => [model, effort, runs, mixedRuns, usd]);
  assert.deepEqual(rows, [['claude-opus-5', 'medium', 1, 1, 6]]);
});

test('agentMix renders one row per setting with $/run; a missing effort reads "not recorded"', () => {
  const md = renderMarkdown(mixFixture());
  assert.match(md, /## Per agent type × model × effort/);
  assert.match(md, /\| reviewer \| claude-opus-5 \| high \| 2 \| 1 \| 5 \| \$25\.00 \| \$12\.50 \|/);
  assert.match(md, /\| reviewer \| claude-haiku-4-5 \| not recorded \| 1 \| 0 \| 1 \| \$1\.00 \| \$1\.00 \|/);
});

// ---- redo and escalation rate (#370) ---------------------------------------------

const named = (id, name, type = 'implementer') => ({ sessionId: 's1', agent: { id, type, name } });
const runAt = (requestId, model, ts) => ({ ...asst(requestId, usage({ input_tokens: 1e6 }), { model, ts }), effort: 'high' });
const sendCall = (id, input) => asst(`send-${id}`, usage(), { ts: '2026-10-01T13:00:00Z', content: [{ type: 'tool_use', id, name: 'SendMessage', input }] });
const sendResult = (id, result, { textOnly = false } = {}) => ({
  type: 'user', uuid: `u${n++}`, timestamp: '2026-10-01T13:00:01Z', ...(!textOnly && { toolUseResult: result }),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: JSON.stringify(result) }] }] },
});
const fitOf = (r) => Object.fromEntries(r.agentMix.map((m) => [`${m.type} ${m.model}`, [m.runs, m.warmRedos, m.escalations, m.redoOrEscalation]]));

test('a SendMessage that resumes a finished subagent run is a warm redo of that run, counted once per run; one queued for a running run is a steer', () => {
  const c = createCollector({ prices: PRICES });
  c.add(runAt('w1', 'claude-opus-5', '2026-10-01T12:00:00Z'), named('a1', 'impl_issue_r-5'));
  c.add(runAt('w2', 'claude-opus-5', '2026-10-01T12:00:00Z'), named('a2', 'impl_issue_r-6'));
  c.add(runAt('w3', 'claude-opus-5', '2026-10-01T12:00:00Z'), named('a3', 'impl_issue_r-7'));
  // a finished run is resumed with the message
  c.add(sendCall('s1', { to: 'a1', message: 'fix the red test' }), MAIN);
  c.add(sendResult('s1', { success: true, message: 'Resuming agent a1', resumedAgentId: 'a1', pin: { id: 'a1' } }), MAIN);
  // a second message to the same run: still one run that needed a redo; a record without toolUseResult is read from the result text
  c.add(sendCall('s2', { to: 'impl_issue_r-5', message: 'and the lint' }), MAIN);
  c.add(sendResult('s2', { success: true, resumedAgentId: 'a1', pin: { id: 'a1' } }, { textOnly: true }), MAIN);
  // a running one only has it queued (the pin names the run, no resumedAgentId): a steer, not a redo
  c.add(sendCall('s3', { to: 'a2', message: 'scope changed' }), MAIN);
  c.add(sendResult('s3', { success: true, message: 'Message queued for delivery to a2', pin: { id: 'a2' } }), MAIN);
  // not redos: a notify-only call with no body, a refused send, a send to a session inbox
  c.add(sendCall('s4', { to: 'a3', notify_when_idle: true, message: '' }), MAIN);
  c.add(sendResult('s4', { success: true, pin: { id: 'a3' } }), MAIN);
  c.add(sendCall('s5', { to: 'a3', message: 'go on' }), MAIN);
  c.add(sendResult('s5', { success: false, message: 'Agent a3 was stopped by the user and won\'t be resumed.' }), MAIN);
  c.add(sendCall('s6', { to: 'ticket-r-7', message: 'hello' }), MAIN);
  c.add(sendResult('s6', { success: true, message: "Message sent to ticket-r-7's inbox" }), MAIN);
  const rows = c.report().agentMix;
  assert.deepEqual(rows.map((m) => [m.runs, m.warmRedos, m.steered, m.escalations, m.redoOrEscalation]), [[3, 1, 1, 0, 1]]);
});

test('a resumed reviewer is a re-run (a re-review after fixes): its rows count it apart and carry no redo rate', () => {
  const c = createCollector({ prices: PRICES });
  c.add(runAt('rv1', 'claude-opus-5', '2026-10-01T12:00:00Z'), named('r1', 'review_issue_r-5', 'reviewer'));
  c.add(runAt('rv2', 'claude-opus-5', '2026-10-01T12:00:00Z'), named('r2', 'review_issue_r-6', 'reviewer'));
  c.add(sendCall('rs1', { to: 'r1', message: 'fixes are in, re-review' }), MAIN);
  c.add(sendResult('rs1', { success: true, resumedAgentId: 'r1', pin: { id: 'r1' } }), MAIN);
  const [row] = c.report().agentMix;
  assert.deepEqual([row.runs, row.warmRedos, row.reRuns, row.redoOrEscalation], [2, 0, 1, null]);
  assert.match(renderMarkdown(c.report()), /\| reviewer \| claude-opus-5 \| high \| 2 \| 0 \| 2 \| \$10\.00 \| \$5\.00 \| 0 \| 1 \| 0 \| 0 \| not rated \|/);
});

test('a warm redo sent from a timeOnly window still counts for the run it reached (--session keeps the run, not the sender)', () => {
  const c = createCollector({ prices: PRICES });
  c.add(runAt('t1', 'claude-opus-5', '2026-10-01T12:00:00Z'), named('a1', 'impl_issue_r-5'));
  const director = { ...MAIN, timeOnly: true };
  c.add(sendCall('ts1', { to: 'a1', message: 'fix it' }), director);
  c.add(sendResult('ts1', { success: true, resumedAgentId: 'a1', pin: { id: 'a1' } }), director);
  assert.deepEqual(c.report().agentMix.map((m) => [m.runs, m.warmRedos]), [[1, 1]]);
});

test('a sendsOnly record feeds the redo signal alone: no spend, no timeline, and a send outside --since is ignored (#378)', () => {
  const c = createCollector({ prices: PRICES, since: '2026-10-01' });
  c.add(runAt('so1', 'claude-opus-5', '2026-10-01T12:00:00Z'), named('a1', 'impl_issue_r-5'));
  const director = { ...MAIN, sendsOnly: true };
  c.add(runAt('so2', 'claude-opus-5', '2026-10-01T12:00:00Z'), director);
  c.add(sendCall('so3', { to: 'a1', message: 'fix it' }), director);
  c.add(sendResult('so3', { success: true, resumedAgentId: 'a1', pin: { id: 'a1' } }), director);
  c.add({ ...sendResult('so3', { success: true, resumedAgentId: 'a9', pin: { id: 'a9' } }), timestamp: '2026-09-01T00:00:00Z' }, director);
  const r = c.report();
  assert.equal(r.totals.requests, 1);
  assert.deepEqual(r.agentMix.map((m) => [m.runs, m.warmRedos]), [[1, 1]]);
});

test('a report with no flagged row says so under the fit rule', () => {
  assert.match(renderMarkdown(mixFixture()), /fit flag: [^\n]*\nno row flagged/);
});

test('a later run of the same role and charge on a stronger model line is an escalation of the run before it', () => {
  const c = createCollector({ prices: PRICES });
  // impl on haiku, then impl-2 on opus: the haiku run needed an escalation
  c.add(runAt('e1', 'claude-haiku-4-5', '2026-10-01T10:00:00Z'), named('h1', 'impl_issue_r-5'));
  c.add(runAt('e2', 'claude-opus-5', '2026-10-01T11:00:00Z'), named('o1', 'impl-2_issue_r-5', 'implementer-opus'));
  // a reviewer on opus after an implementer on haiku is another role, not an escalation
  c.add(runAt('e3', 'claude-haiku-4-5', '2026-10-01T10:00:00Z'), named('h2', 'impl_issue_r-6'));
  c.add(runAt('e4', 'claude-opus-5', '2026-10-01T11:00:00Z'), named('o2', 'review_issue_r-6', 'reviewer'));
  // a cold redo on the same model line, and a step down, are not escalations
  c.add(runAt('e5', 'claude-haiku-4-5', '2026-10-01T10:00:00Z'), named('h3', 'impl_issue_r-7'));
  c.add(runAt('e6', 'claude-haiku-4-5', '2026-10-01T11:00:00Z'), named('h4', 'impl-2_issue_r-7'));
  c.add(runAt('e7', 'claude-opus-5', '2026-10-01T10:00:00Z'), named('o3', 'impl_issue_r-8', 'implementer-opus'));
  c.add(runAt('e8', 'claude-haiku-4-5', '2026-10-01T11:00:00Z'), named('h5', 'impl-2_issue_r-8'));
  // only the run just before the stronger one escalated: h6 was cold-redone as h7, which was escalated
  c.add(runAt('e9', 'claude-haiku-4-5', '2026-10-02T10:00:00Z'), named('h6', 'impl_issue_r-9'));
  c.add(runAt('e10', 'claude-haiku-4-5', '2026-10-02T11:00:00Z'), named('h7', 'impl-2_issue_r-9'));
  c.add(runAt('e11', 'claude-opus-5', '2026-10-02T12:00:00Z'), named('o4', 'impl-3_issue_r-9', 'implementer-opus'));
  // an unnamed run has no charge to follow
  c.add(runAt('e12', 'claude-haiku-4-5', '2026-10-01T10:00:00Z'), sub('u1', 'implementer'));
  assert.deepEqual(fitOf(c.report()), {
    'implementer claude-haiku-4-5': [8, 0, 2, 2],
    'implementer-opus claude-opus-5': [3, 0, 0, 0],
    'reviewer claude-opus-5': [1, 0, 0, null], // a reviewer carries no redo rate
  });
});

test('a run both redone warm and escalated counts once in redoOrEscalation', () => {
  const c = createCollector({ prices: PRICES });
  c.add(runAt('b1', 'claude-haiku-4-5', '2026-10-01T10:00:00Z'), named('h1', 'impl_issue_r-5'));
  c.add(sendCall('b-s', { to: 'h1', message: 'retry' }), MAIN);
  c.add(sendResult('b-s', { success: true, resumedAgentId: 'h1', pin: { id: 'h1' } }), MAIN);
  c.add(runAt('b2', 'claude-opus-5', '2026-10-01T14:00:00Z'), named('o1', 'impl-2_issue_r-5'));
  assert.deepEqual(fitOf(c.report())['implementer claude-haiku-4-5'], [1, 1, 1, 1]);
});

const fitRow = (type, model, effort, runs, redoOrEscalation) => ({ type, model, effort, runs, redoOrEscalation });

test('fitFlags: a row clearly worse than the next model line up in its family is flagged; thin rows and small gaps are not', () => {
  assert.equal(FIT_MIN_RUNS, 10);
  assert.equal(FIT_GAP, 0.2);
  const rows = [
    fitRow('implementer', 'claude-sonnet-5-5', 'medium', 10, 5), // 50%
    fitRow('implementer', 'claude-sonnet-5-5', 'low', 9, 9), // 100%, but n=9: thin
    fitRow('implementer', 'claude-haiku-5-5', 'low', 12, 6), // 50% vs sonnet (pooled 14/19 = 74%): better, not flagged
    // the next line up, pooled over its versions and efforts and over the family's -opus type: 3 of 10 = 30%
    fitRow('implementer-opus', 'claude-opus-5-5', 'high', 6, 1),
    fitRow('implementer', 'claude-opus-5', 'medium', 4, 2),
    fitRow('explore', 'claude-sonnet-5-5', 'high', 20, 10), // 50% vs opus 8 of 20 = 40%: under the gap
    fitRow('explore', 'claude-opus-5-5', 'high', 20, 8),
    // a reviewer is never rated: its resumes are re-reviews, not misfits
    fitRow('reviewer', 'claude-sonnet-5-5', 'high', 20, 20),
    fitRow('reviewer', 'claude-opus-5-5', 'high', 20, 0),
    fitRow('recon', 'claude-sonnet-5-5', 'low', 30, 30), // no model up in its family to compare with
    // the nearest line up with enough runs is the comparison: sonnet (n=5) is thin, so haiku meets opus
    fitRow('general-purpose', 'claude-haiku-5-5', 'low', 10, 8),
    fitRow('general-purpose', 'claude-sonnet-5-5', 'low', 5, 0),
    fitRow('general-purpose', 'claude-opus-5-5', 'high', 10, 1),
  ];
  assert.deepEqual(fitFlags(rows), [
    { type: 'implementer', model: 'claude-sonnet-5-5', effort: 'medium', runs: 10, rate: 0.5, up: 'opus', upRuns: 10, upRate: 0.3 },
    { type: 'general-purpose', model: 'claude-haiku-5-5', effort: 'low', runs: 10, rate: 0.8, up: 'opus', upRuns: 10, upRate: 0.1 },
  ]);
  // the pooled next line up is thin too, and none above it qualifies: no flag
  assert.deepEqual(fitFlags(rows.filter((r) => r.model !== 'claude-opus-5' && r.type !== 'general-purpose')), []);
});

test('the type × model × effort section shows the redo and escalation columns, its flag rule and each flag', () => {
  const c = createCollector({ prices: PRICES });
  for (let i = 0; i < 10; i++) {
    c.add(runAt(`f-h${i}`, 'claude-haiku-4-5', '2026-10-01T10:00:00Z'), named(`h${i}`, `impl_issue_r-${i + 1}`));
    if (i < 6) c.add(runAt(`f-o${i}`, 'claude-opus-5', '2026-10-01T11:00:00Z'), named(`o${i}`, `impl-2_issue_r-${i + 1}`, 'implementer-opus'));
    else c.add(runAt(`f-o${i}`, 'claude-opus-5', '2026-10-01T11:00:00Z'), named(`o${i}`, `impl_issue_q-${i + 1}`, 'implementer-opus'));
  }
  const r = c.report();
  assert.deepEqual(r.agentFit.flags.map((f) => [f.type, f.model, f.runs, f.rate, f.up, f.upRuns, f.upRate]), [['implementer', 'claude-haiku-4-5', 10, 0.6, 'opus', 10, 0]]);
  const md = renderMarkdown(r);
  assert.match(md, /\| type \| model \| effort \| runs \| mixed \| requests \| \$ \| \$\/run \| warm redo \| re-run \| steered \| escalated \| redo or escalation \|/);
  assert.match(md, /\| implementer \| claude-haiku-4-5 \| high \| 10 \| 0 \| 10 \| \$10\.00 \| \$1\.00 \| 0 \| 0 \| 0 \| 6 \| 6 \(60%\) \|/);
  assert.match(md, /\| implementer-opus \| claude-opus-5 \| high \| 10 \| 0 \| 10 \| \$50\.00 \| \$5\.00 \| 0 \| 0 \| 0 \| 0 \| 0 \(0%\) \|/);
  assert.match(md, /warm redo: runs a SendMessage resumed after they finished/);
  assert.match(md, /steered: runs a message reached while still running \(not in the rate\)/);
  assert.match(md, /reviewer: a resumed run is a re-review after fixes, counted as re-run and left out of the rate and the flag/);
  assert.match(md, /upper bound: a resumed send that assigns a follow-on step counts too/);
  assert.match(md, /over the nearest model line up in its family that also has at least 10 runs/);
  assert.match(md, /20 points/);
  assert.match(md, /⚠ fit implementer · claude-haiku-4-5 · high: redo or escalation 60% \(n=10\) vs 0% on opus \(n=10\) — a routing decision/);
});

// ---- stale model stamps (#113) -------------------------------------------------

const GEN_PRICES = { models: {
  'claude-fable-5-1': {}, 'claude-opus-5-5': {}, 'claude-opus-5': {}, 'claude-sonnet-5-5': {}, 'claude-sonnet-5': {}, 'claude-haiku-4-5-20251001': {},
} };

test('currentGenerations: the newest version of each line in prices.json; a date suffix is no version', () => {
  assert.deepEqual(currentGenerations(GEN_PRICES), { fable: '5.1', opus: '5.5', sonnet: '5.5', haiku: '4.5' });
});

const staleOf = (text) => staleStamps(text, currentGenerations(GEN_PRICES)).map(({ line, model, current }) => [line, model, current]);

test('staleStamps: a stamp naming an older model of its line is stale; the current one is not', () => {
  assert.deepEqual(staleOf('a rule (verified: 2026-10, Opus 5)'), [[1, 'Opus 5', '5.5']]);
  assert.deepEqual(staleOf('a rule (verified: 2026-10, Opus 5.5)'), []);
  assert.deepEqual(staleOf('x\n(verified: 2026-09 (claude-sonnet-5))'), [[2, 'claude-sonnet-5', '5.5']]);
  assert.deepEqual(staleOf('(verified: 2026-08, Opus 4.7)'), [[1, 'Opus 4.7', '5.5']]);
});

test('staleStamps: a model that ends a sentence is still read', () => {
  assert.deepEqual(staleOf('verified: 2026-10, Opus 4.7.'), [[1, 'Opus 4.7', '5.5']]);
  assert.deepEqual(staleOf('verified: 2026-10, Opus 5.'), [[1, 'Opus 5', '5.5']]);
  assert.deepEqual(staleOf('verified: 2026-10, Opus 5.5.'), []);
});

test('staleStamps: a dated snapshot is read as its base version, not its date', () => {
  assert.deepEqual(staleOf('(verified: 2026-10, claude-opus-5-20260101)'), [[1, 'claude-opus-5-20260101', '5.5']]);
  assert.deepEqual(staleOf('(verified: 2026-10, claude-opus-5-5-20260101)'), []);
});

test('staleStamps: every model a stamp names is checked, and only inside the stamp', () => {
  assert.deepEqual(staleOf('(verified: 2026-10, Opus 5.5 + Sonnet 5 defaults)'), [[1, 'Sonnet 5', '5.5']]);
  assert.deepEqual(staleOf('Opus 4 used to fail here (verified: 2026-10, Opus 5.5) and Sonnet 4 too'), []);
});

test('staleStamps: issue-only stamps, unknown lines and models newer than prices.json are not stale', () => {
  assert.deepEqual(staleOf('(verified: 2026-10, #80, #89)'), []);
  assert.deepEqual(staleOf('(verified: 2026-10, Mythos 1)'), []);
  assert.deepEqual(staleOf('(verified: 2026-10, Haiku 5.5)'), []);
  assert.deepEqual(staleOf('Opus 4 with no stamp at all'), []);
});

test('checkStamps scans the CLAUDE.md chain, workspace/docs/, agents/, rules/ and skills/, nothing else', () => {
  const root = tempDir('stamps-');
  const put = (rel, text) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  const old = 'rule (verified: 2026-09, Opus 5)\n';
  put('workspace/CLAUDE.md', 'ok (verified: 2026-10, Opus 5.5)\n' + old);
  put('workspace/web/CLAUDE.md', old);
  put('agents/ROUTING.md', old);
  put('skills/x/SKILL.md', old);
  put('skills/x/references/more.md', old);
  put('docs/notes.md', old);
  put('workspace/docs/api.md', old);
  put('workspace/docs/deep/more.md', old);
  put('workspace/notes.md', old);
  put('rules/testing-traps.md', old);
  put('rules/deep/more.md', old);
  const found = checkStamps(root, GEN_PRICES).map(({ file, line }) => `${file}:${line}`);
  assert.deepEqual(found.sort(), ['agents/ROUTING.md:1', 'rules/deep/more.md:1', 'rules/testing-traps.md:1', 'skills/x/SKILL.md:1', 'skills/x/references/more.md:1', 'workspace/CLAUDE.md:2', 'workspace/docs/api.md:1', 'workspace/docs/deep/more.md:1', 'workspace/web/CLAUDE.md:1']);
});

test('the Doc reads section says it counts Read calls only and cannot see @-import loads (#349)', () => {
  const c = createCollector({ prices: PRICES, docPrefixes: ['code/docs/'] });
  c.add(asst('r1', usage({ input_tokens: 1, output_tokens: 1 }), { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/h/code/docs/web/TESTING-TRAPS.md' } }] }), MAIN);
  const md = renderMarkdown(c.report());
  assert.match(md, /\*\*Doc reads\*\*[\s\S]*Read calls only[\s\S]*@-import[\s\S]*\| code\/docs\/web\/TESTING-TRAPS\.md \| 1 \|/);
});

test('the shipped prices.json prices a claude-haiku-5-5 record, dated ids included (#196)', () => {
  const shipped = JSON.parse(readFileSync(new URL('../prices.json', import.meta.url), 'utf8'));
  const m = shipped.models['claude-haiku-5-5'];
  assert.ok(m, 'claude-haiku-5-5 is in prices.json');
  const c = createCollector({ prices: shipped });
  c.add(asst('rh', usage({ input_tokens: 1e5, output_tokens: 1e5 }), { model: 'claude-haiku-5-5' }), MAIN);
  const r = c.report();
  assert.notEqual(r.totals.usd, null);
  assert.equal(r.totals.usd.toFixed(8), ((m.input + m.output) / 10).toFixed(8)); // 100k prompt: the base tier
  assert.equal(priceUsage(usage({ input_tokens: 1e5 }), 'claude-haiku-5-5-20261001', shipped).usd.toFixed(8), (m.input / 10).toFixed(8));
  // over 100k the published long-prompt rate applies: $0.50/MTok input
  assert.equal(priceUsage(usage({ input_tokens: 100001 }), 'claude-haiku-5-5', shipped).usd.toFixed(8), ((100001 * 0.5) / 1e6).toFixed(8));
});

// $/MTok — a model with a prompt-length tier (#202)
const TIERED = {
  models: {
    'claude-tiered': {
      input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1,
      longPrompt: { over: 100000, input: 5, output: 25, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 },
    },
    'claude-flat': { input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1 },
  },
};

test('a prompt-length tier prices the whole request at the long rates only once the prompt is over the threshold (#202)', () => {
  const at = (inp) => priceUsage(usage({ input_tokens: inp, output_tokens: 1e6 }), 'claude-tiered', TIERED).usd;
  assert.equal(at(99999).toFixed(6), (99999 / 1e6 + 5).toFixed(6)); // below: base rates
  assert.equal(at(100000).toFixed(6), (100000 / 1e6 + 5).toFixed(6)); // exactly at: "over 100,000" is not met
  assert.equal(at(100001).toFixed(6), ((100001 * 5) / 1e6 + 25).toFixed(6)); // above: long rates for every kind
});

test('the tier threshold counts input + cache write + cache read, and prices each kind at its long rate (#202)', () => {
  const u = usage({
    input_tokens: 40000, cache_read_input_tokens: 40000,
    cache_creation: { ephemeral_5m_input_tokens: 10000, ephemeral_1h_input_tokens: 10001 },
  });
  const expected = (40000 * 5 + 40000 * 0.5 + 10000 * 6.25 + 10001 * 10) / 1e6;
  assert.equal(priceUsage(u, 'claude-tiered', TIERED).usd.toFixed(8), expected.toFixed(8));
  const flat = priceUsage(u, 'claude-flat', TIERED).usd;
  assert.equal(flat.toFixed(8), ((40000 * 1 + 40000 * 0.1 + 10000 * 1.25 + 10001 * 2) / 1e6).toFixed(8));
});

test('the shipped Haiku 5.5 carries the 100k tier from the pricing page (#202)', () => {
  const shipped = JSON.parse(readFileSync(new URL('../prices.json', import.meta.url), 'utf8'));
  assert.deepEqual(shipped.models['claude-haiku-5-5'].longPrompt, {
    over: 100000, input: 0.5, output: 2.5, cacheWrite5m: 0.625, cacheWrite1h: 1, cacheRead: 0.05,
  });
  assert.equal(priceUsage(usage({ input_tokens: 1e6 }), 'claude-haiku-5-5', shipped).usd, 0.5);
});

test('priceCheck: summed tiered-model cost-state tokens price at base rates, not as one long request (#202)', () => {
  // 1M input + 1M output across many short requests: $1 + $5 at the base rates
  const pc = checkOf(TIERED, costStateOf({ 'claude-tiered': mu({ costUSD: 6 }) }));
  assert.deepEqual(pc.models['claude-tiered'], { files: 1, excepted: 0, band: 1, longPrompt: 1, drift: [] });
});

test('priceCheck: a tiered model whose cost-state $ includes long-prompt requests is no false drift, a flat model at that $ is real drift (#223)', () => {
  // summed 1M in + 1M out: $6 if every request is short, $30 if every one is long; $20 is a mix
  const day = { type: 'cost-state', sessionId: 's1', totalCostUSD: 1, modelUsage: { 'claude-tiered': mu({ costUSD: 20 }), 'claude-flat': mu({ costUSD: 20 }) } };
  const pc = checkOf(TIERED, day);
  assert.deepEqual(pc.models['claude-tiered'], { files: 1, excepted: 0, band: 1, longPrompt: 1, drift: [] });
  assert.equal(pc.models['claude-flat'].drift.length, 1);
  assert.ok(Math.abs(pc.models['claude-flat'].drift[0] - (20 / 6 - 1) * 100) < 0.01);
});

test('priceCheck: a tiered model above even the all-long price is still drift (#223)', () => {
  const pc = checkOf(TIERED, costStateOf({ 'claude-tiered': mu({ costUSD: 33 }) })); // all-long is $30
  assert.equal(pc.models['claude-tiered'].drift.length, 1);
});

test('priceCheck: the render says a tiered model is range-checked against its long-prompt price (#223)', () => {
  const c = createCollector({ prices: TIERED });
  c.add(asst('r1', usage({ input_tokens: 1 })), MAIN);
  c.add(costStateOf({ 'claude-tiered': mu({ costUSD: 20 }) }), MAIN);
  assert.match(renderMarkdown(c.report()), /1 of 1 model-files .*long-prompt/);
});

test('runs over the line honour CLAUDE_CTX_AGENT_SOFT / CLAUDE_CTX_AGENT_HARD, as the hook does (#399)', () => {
  const saved = { soft: process.env.CLAUDE_CTX_AGENT_SOFT, hard: process.env.CLAUDE_CTX_AGENT_HARD };
  process.env.CLAUDE_CTX_AGENT_SOFT = '50000';
  process.env.CLAUDE_CTX_AGENT_HARD = '100000';
  try {
    const c = createCollector({ prices: PRICES });
    const one = (id, peak) => c.add(asst('r-' + id, usage({ input_tokens: peak, output_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } }), { ts: '2026-11-02T10:00:00Z' }), { sessionId: 's1', agent: { id, type: 'recon' } });
    one('big', 120e3);
    one('mid', 60e3);
    one('small', 40e3);
    const r = c.report().time.overLine;
    assert.deepEqual([r.soft, r.hard, r.over, r.overSoft], [50e3, 100e3, 1, 2]);
    assert.match(renderMarkdown(c.report(), { top: 5 }), /1 of 3 runs over 100k; 2 over the 50k soft line/);
  } finally {
    for (const [k, v] of [['CLAUDE_CTX_AGENT_SOFT', saved.soft], ['CLAUDE_CTX_AGENT_HARD', saved.hard]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
