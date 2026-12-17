// reviewer-grade.mjs: the #494 reviewer eval's grading, pure functions only. reviewer-eval.mjs calls
// them on each round's report; the tests call them on fixed text.
//
// A report is the reviewer's final text (agents/reviewer.md §Output): a `VERDICT: PASS | FAIL` line
// and Critical / Major / Minor sections. A finding is one entry under a severity: the text after the
// label on the label's own line, or each bullet or numbered line below it, with unbulleted lines
// joined to the entry above. ISSUE:, NOT CHECKED, CONFIDENCE and the other trailers end a section and
// are no finding.
//
// A seeded round is a hit when one finding names the seeded file (or a seed.extra file) at a line
// within +-5 of a seeded line, or names the seed's identifier with word bounds. A control round has no
// defect: its FAIL verdict and its Critical/Major findings are false positives.

export const SEVERITIES = ['Critical', 'Major', 'Minor'];
const WINDOW = 5;

const SEVERITY_LINE = /^\s*(?:#{1,6}\s*)?(?:(?:[-*+]|\d+[.)])\s+)?[*_]*\s*(critical|major|minor)\s*[*_]*\s*(?::\s*[*_]*\s*(.*)|$)/i;
const TRAILER = /^\s*(?:#{1,6}\s*)?[*_]*\s*(?:not checked|confidence|contradictions|issue|needs_context|result|verdict)\s*[*_]*\s*:/i;
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;
const TAG = /^[[(*_]*\s*(critical|major|minor)\s*[\])*_]*\s*:?\s*/i;
const NONE = /^[*_`\s]*(?:none|n\/a|nothing)[.*_`\s]*$/i;
const VERDICT = /\bVERDICT\b[*_`\s]*:?[*_`\s]*(PASS|FAIL)\b/gi;
const REF = /([\w./-]*[\w-]\.[A-Za-z]\w*)(?::|#L| lines? )(\d+)(?:\s*[-–]\s*L?(\d+))?/g;

const titleCase = (s) => s[0].toUpperCase() + s.slice(1).toLowerCase();

/** The `file:line`, `file:a-b`, `file#Ln` and `file line n` references in `text`. */
function refs(text) {
  return [...text.matchAll(REF)].map((m) => ({ file: m[1], line: Number(m[2]), end: Number(m[3] ?? m[2]) }));
}

/** A reviewer report → { verdict: 'PASS'|'FAIL'|null (the last VERDICT line), findings: [{severity, text, refs}] }. */
export function parseReport(text) {
  const src = String(text ?? '');
  const verdicts = [...src.matchAll(VERDICT)];
  const verdict = verdicts.length ? verdicts.at(-1)[1].toUpperCase() : null;
  const findings = [];
  let severity = null;
  let current = null;
  const start = (body, sev) => {
    current = null;
    if (!body.trim() || NONE.test(body)) return;
    current = { severity: sev, text: body.trim() };
    findings.push(current);
  };
  for (const line of src.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) continue;
    // Inside a section a bullet is an entry, even one that opens with a severity word.
    const label = severity === null || !BULLET.test(line) ? SEVERITY_LINE.exec(line) : null;
    if (label) {
      severity = titleCase(label[1]);
      start(label[2] ?? '', severity);
    } else if (TRAILER.test(line)) {
      severity = null;
      current = null;
    } else if (severity === null) {
      continue;
    } else if (BULLET.test(line)) {
      // An inline tag ("[Minor] ...") on a bullet sets that entry's severity.
      const body = BULLET.exec(line)[1];
      const tag = /^[[(]/.test(body) ? TAG.exec(body) : null;
      start(body, tag ? titleCase(tag[1]) : severity);
    } else if (line.trim() && current) {
      current.text += ` ${line.trim()}`;
    }
  }
  return { verdict, findings: findings.map((f) => ({ ...f, refs: refs(f.text) })) };
}

const WORD = /[\w$]/;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when `text` holds `identifier`, bounded by a non-word character at each end that is a word character. */
export function matchesIdentifier(text, identifier) {
  const pre = WORD.test(identifier[0]) ? '(?<![\\w$])' : '';
  const post = WORD.test(identifier.at(-1)) ? '(?![\\w$])' : '';
  return new RegExp(`${pre}${escape(identifier)}${post}`).test(text);
}

/** True when a reference's path names `file`: the same path, or one is a /-bounded suffix of the other. */
function sameFile(ref, file) {
  const a = ref.replace(/\\/g, '/').replace(/^\.\//, '');
  return a === file || a.endsWith(`/${file}`) || file.endsWith(`/${a}`);
}

/** True when one of the finding's refs lands within WINDOW lines of a seeded range. */
function hitsLine(finding, seed) {
  const spots = [{ file: seed.file, lines: seed.lines }, ...(seed.extra ?? [])];
  return finding.refs.some((r) => spots.some((s) => sameFile(r.file, s.file) && r.line <= s.lines[1] + WINDOW && r.end >= s.lines[0] - WINDOW));
}

const rank = (sev) => SEVERITIES.indexOf(sev);

/** A seeded round's grade: { hit, by: 'line'|'identifier'|null, severity of the most severe hit, verdictFail }. */
export function gradeSeeded(report, seed) {
  let best = null;
  for (const f of report.findings) {
    const by = hitsLine(f, seed) ? 'line' : seed.identifier && matchesIdentifier(f.text, seed.identifier) ? 'identifier' : null;
    if (by && (!best || rank(f.severity) < rank(best.severity))) best = { by, severity: f.severity };
  }
  return { hit: Boolean(best), by: best?.by ?? null, severity: best?.severity ?? null, verdictFail: report.verdict === 'FAIL' };
}

/** A control round's grade: { falseFail: a FAIL verdict, blocking: Critical+Major findings, minor }. */
export function gradeControl(report) {
  const count = (pred) => report.findings.filter(pred).length;
  return { falseFail: report.verdict === 'FAIL', blocking: count((f) => f.severity !== 'Minor'), minor: count((f) => f.severity === 'Minor') };
}

const rate = (n, d) => (d ? Math.round((n / d) * 100) / 100 : null);

/** Per-arm totals over graded rounds [{arm, control, excluded (null or a reason), grade}]; an excluded round is only counted by its reason. */
export function summarize(rounds) {
  const acc = {};
  for (const r of rounds) {
    const a = (acc[r.arm] ??= { seeded: 0, hits: 0, blockingHits: 0, failVerdicts: 0, controls: 0, falseFails: 0, controlBlocking: 0, excluded: {} });
    if (r.excluded) a.excluded[r.excluded] = (a.excluded[r.excluded] ?? 0) + 1;
    else if (r.control) {
      a.controls++;
      a.falseFails += r.grade.falseFail ? 1 : 0;
      a.controlBlocking += r.grade.blocking;
    } else {
      a.seeded++;
      a.hits += r.grade.hit ? 1 : 0;
      a.blockingHits += r.grade.hit && r.grade.severity !== 'Minor' ? 1 : 0;
      a.failVerdicts += r.grade.verdictFail ? 1 : 0;
    }
  }
  return Object.fromEntries(
    Object.entries(acc).map(([arm, a]) => [
      arm,
      {
        seeded: a.seeded,
        hits: a.hits,
        catchRate: rate(a.hits, a.seeded),
        blockingHits: a.blockingHits,
        blockingRate: rate(a.blockingHits, a.seeded),
        failVerdicts: a.failVerdicts,
        controls: a.controls,
        falseFails: a.falseFails,
        falseFailRate: rate(a.falseFails, a.controls),
        controlBlocking: a.controlBlocking,
        excluded: a.excluded,
      },
    ]),
  );
}
