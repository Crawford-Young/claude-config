#!/usr/bin/env node
// bash-guard.mjs — consolidated PreToolUse guard for Bash/PowerShell commands.
// Port + extension of pretooluse-guard.ps1. Wire with matcher "Bash|PowerShell".
//
// Blocks (exit 2). Rule numbers are stable; a gap is a cut rule (#291, #293, #368).
//   1. git add -A/--all/. and git commit -a/--all/-am, any flag order, in a
//      shared checkout: a main checkout under the workspace root, which carries
//      concurrent sessions' files. A linked worktree and a repo outside the
//      workspace (a temp repo) are one owner's; a dir the guard can't resolve or
//      place in a repo counts as shared (#368). `git add -N` stages no content.
//   2. git add/commit of real env files (.env, .env.local — secrets)
//   3. gate commands (by command word: pnpm test, node --test, just check,
//      cargo test/clippy…) piped onward — the pipe's exit code masks the gate's
//   4. PowerShell Set-Content/Out-File/Add-Content (mojibake + BOM on UTF-8)
//   6. on the claude-config MAIN checkout — the live junction surface, which
//      carries other sessions' uncommitted edits: a git checkout/switch off a
//      branch, a file restore (checkout -- <path>, checkout ., restore,
//      checkout-index --force), or a
//      commit on main (it sweeps or strands live edits and breaks land.mjs
//      sync's fast-forward; land.mjs commits from its own worktree)
//   7. a shell-launched `claude` on a usage-billed model (--model fable|mythos,
//      --model=…, or a *MODEL env var set anywhere in the command) without a
//      live FABLE OK marker — the same single-use clearance the Agent and
//      /model gates spend (_hooklib.mjs), logged to the same dispatch log
//   8. git push / gh pr create / gh pr merge without the user's approval in
//      the transcript (CLAUDE.md: "Push, PR create, PR merge need explicit user
//      approval"). `git push --dry-run` and a remote branch delete are exempt.
//      Approval comes from the latest AskUserQuestion answer
//      (`toolUseResult.answers`) and the latest prompt the user typed in an
//      interactive session (#180: origin human, promptSource typed/queued/
//      suggestion_accepted — never a tool result, peer or teammate message,
//      task notification, hook or reminder injection, sidechain or claude -p
//      prompt; pasted blocks and reminders inside it are cut). A --bg
//      session's prompt or a process's first prompt, which a model can supply
//      as a launch argument, never approves but still refuses.
//      Newest first, the first that approves wins; an answer that doesn't
//      approve blocks, and so does a typed prompt that refuses; a neutral
//      typed prompt defers to the older. A typed approval is ship words only
//      ("lgtm push and pr", "ok, merge it"), with no question mark.
//      State lives in a small file keyed by the approving record's uuid.
//      When an approval's first gated call is a lone canonical command
//      (canonicalShip: `[cd <abs path> &&] git push <remote> <branch>`,
//      `gh pr create …` or `gh pr merge …`, nothing else but a redirect and
//      a tail/head), it binds to the `host/owner/repo#branch` that call
//      ships, read live, and covers that branch's later pushes, one PR create
//      and one merge, which uses it up (#305). Every later gated call under a
//      bound approval must be a lone canonical command too. Any other first
//      call spends one-shot as before: each verb once, and the approval never
//      binds. An answer whose questions lead with `owner/repo:` labels binds
//      per repo; a repo no label names blocks (repoScope, #456).
//      A command holding more than one gated verb is blocked outright unless
//      it is a canonical chain for one target (#456), so a compound never
//      spends one approval twice.
//      A remote branch delete (`push --delete`/`-d`, or every refspec `:branch`)
//      is exempt like --dry-run; a push that also pushes a ref stays gated.
//      A spend records its call's tool_use_id; if that call's transcript
//      tool_result is_error, the next gated call refunds the spend (#147) —
//      unless gh's error says a merge's branch cleanup failed after it (#317).
//      A bound approval refunds an errored create or merge, and is released
//      when every call under it errored.
//      Beside the approval, before it is read (shipReadyReason, #386): a
//      `gh pr create` needs a qa.mjs PASS stamp for the commit its PR opens
//      on, and a `gh pr merge` a PR whose head has check runs, all finished
//      success/neutral/skipped, none older than 60 minutes, and is not behind
//      its base; a push chained before the merge must send that head already.
//      Both read through `gh api` (REST); a call the guard can't read as
//      canonical, or state it can't read, blocks. A `--help`/`-h` call reads
//      nothing here.
//  12. A node/bun inline script (-e/--eval/-p/--print) or a deno eval script
//      holding a substitution its shell runs before the runtime starts: in
//      bash an unescaped backtick or `$(` outside single quotes, in PowerShell
//      a `$(` (a backtick is its escape char and runs nothing). A JS template
//      literal in a double-quoted `node -e` ran `cd ~/.claude` and `rm -f`
//      during #249 (#258). Single quotes or a script file keep it literal.
//      Read off parsed calls.
//  13. gh issue edit -b/--body/-F/--body-file that drops or rewords a
//      non-blank line of the issue's live body (read with `gh issue view`),
//      in order; ticking a box (`- [ ]` → `- [x]`) passes, and so do added
//      lines unless one holds a `<!--` outside a code span or fence, which
//      blocks as a rewrite (#388, #430). A body the guard can't read — stdin, a missing file, a
//      substitution or variable, a live body gh can't fetch — counts as a
//      rewrite. A rewrite needs rule 8's approval mechanism with its own
//      wording: an answer or typed prompt naming the issue (`#N`) with a
//      rewrite act; each approval allows one rewrite per issue, spent in its
//      own state file once every other check has passed (issue-body.mjs
//      holds the logic). An approval is scoped to the repo it named (#419). A command with more
//      than one body edit needing approval is blocked outright. The block
//      message points at `gh issue comment` for a correction. A `gh api`
//      write of an issue body (REST `repos/<o>/<r>/issues/<N>` with a body
//      field or --input, not GET; a graphql updateIssue mutation with a body)
//      is blocked with no approval path (#419), and so is one whose endpoint
//      the shell expands into either (#438); a GH_HOST counts as
//      unreadable unless the target names its host.
//
// Scoping (matters as much as the rules): commit-message payloads and heredoc
// bodies not fed to an interpreter are stripped before any rule reads the
// line, and clauses split only on unquoted separators. Rules 1, 2, 4 and 6
// read commands, not words: a git call is a clause whose command word is git, its
// subcommand the first non-option word, and its repo the payload cwd walked
// through every literal cd/Set-Location/pushd clause before THAT call, in text
// order (`git -C` on top) — so `cd a; git status; cd docs && git commit`
// commits in docs, and `echo "git commit" >> notes` is an echo. Only a literal
// target is read (`~` expands): a variable, a substitution, `cd -`, a popd,
// a drive-relative `C:x` (what bash makes of an unquoted `C:\a\b`) or an
// option the guard doesn't know leaves the repo unknown until the next
// literal cd or absolute `git -C` (#368, #440). A bash ( … ) subshell, pipeline stage
// or background job keeps its cd to itself. A quoted command handed to a
// shell (`bash -c`, `sh -c`, `powershell -Command`, `eval`) is parsed as the command it is,
// and so is every command substitution the shell would run — `…`, $(…), <(…),
// bare or inside double quotes or an unquoted-delimiter heredoc (#92);
// single-quoted text stays literal. A `{ … }` block body (PowerShell
// if/foreach/ForEach-Object, a bash group) is parsed in place too (#159), and
// so is an if/elseif/while condition, which PowerShell runs (#214). Every rule
// matches a command by its name (commandName: the basename less a `.exe`, in
// any case, so `C:/…/git.exe` and `GIT` are git), read through the prefixes
// env, timeout, nohup and time and their options (`env -u X`, `timeout -s KILL 5`)
// to the call they run (#239), and through bash's command, exec and builtin
// (`command -p`, `exec -a n`, `builtin command`), stacked, with env -S /
// --split-string's string split into the call it runs (#420), by GNU env's
// escapes (`\_` separates words, `\c` ends the string). A lookup
// (`command -v`/`-V`) or a bare `exec >log` redirect runs no command, and
// neither does `builtin` before a word that is no builtin running or moving
// something (`builtin git push`), nor command/exec/builtin under PowerShell,
// which has no such builtins (Get-Command; env, nohup, timeout and time can
// be binaries there and are read). A redirect and its target (`>log`,
// `2> f`, `2>&1`, `<<<w`), wherever it stands, are no words of the call, so
// `>log git push` and `git >log push` are git push; a closed substitution is
// part of its word (`x=$(command git push)` is one push, read in its body);
// under Bash a backslash quotes the next character, so `g\it` is git, and an
// unquoted `cd C:\a\b` is bash's `cd C:ab`, a dir the guard can't resolve
// (#440; quoted, slashed or under PowerShell it is the path); and env -C /
// --chdir runs its call in its dir, where every rule that reads a call's dir
// judges it (#427). A
// POSIX shell's command line is found past -c, alone or in a flag cluster
// (`bash -lc`), PowerShell's past -Command or -c,
// eval/iex's as their words (shellLine), and a call inside a group or shell
// line belongs to the pipeline stage it runs in (inStage). These are the
// shapes real sessions use: #291 cut the readers for every other prefix,
// runner (xargs, find -exec, parallel) and shell (cmd, zsh, busybox), which
// only guard development ever ran. Two xargs payloads are read again (#327),
// past xargs's own options: `git add` (rules 1 and 2) and `git checkout-index`
// (rule 6), the transcript shapes; xargs running anything else is unread.

// Fail-CLOSED (the exception to the fail-open house rule, see _hooklib.mjs):
// errors log to ~/.claude/hook-errors.log and block. A guard that crashed has
// checked nothing, and a silent allow is invisible — a loud block is not.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { FULL_SHA, isMain, readQaStamp } from '../scripts/lib.mjs';
import {
  BILLED_MODEL,
  block,
  consumeClearance,
  denies,
  logBilled,
  pushGateStateFile,
  readState,
  run,
  writeState,
} from './_hooklib.mjs';
import { apiCall, bodyApproval, bodyChange, bodyEdit, gqlBodyWrite, issueBodyStateFile, issueRepoOf, liveIssueBody, repoKey } from './issue-body.mjs';

export { pushGateStateFile };

const workspaceRoot = () => process.env.CLAUDE_WORKSPACE_ROOT || join(homedir(), 'code');

/** A dir the guard can't resolve: a cd target that is not literal (a variable,
 *  a substitution, `cd -`, a drive-relative `C:x`), a popd, or a relative cd
 *  from one. Distinct from null, which means "no info". Rule 1 counts either
 *  as a shared checkout; rule 6 fails open on both. Not a string, so it can never reach spawnSync or
 *  path.resolve as a path. */
export const UNKNOWN_DIR = Object.freeze({ unknown: 'dir' });

// ---- pure rules (exported for tests) ----------------------------------------

/** Index of the backtick closing a `…` body that starts at i, or -1. */
function closeTick(s, i) {
  for (; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '`') return i;
  }
  return -1;
}

// closeGroup's answers, per opener character and per text: memo[opener] is
// the closer's index + 1, -1 for none, 0 not yet scanned. A few texts are live
// at once (a line, the bodies it recurses into), so the cache holds several
// and is dropped whole when full. `last` skips the Map on a repeat lookup: V8
// doesn't fully hash a long string, so a Map hit on one compares its content.
const groupMemo = { '(': { texts: new Map(), last: null }, '{': { texts: new Map(), last: null } };

/** Index of the `)` closing the `(` at s[at] (a $(…)/<(…)/>(…) body), or with
 *  `open`/`close` the `}` closing a block's `{`, or -1. Quoted text and nested
 *  backticks inside the body can't close it. An opener's answer depends only
 *  on the text after it, so every opener the scan passes is answered on the way
 *  and memoised: a nested opener already answered is jumped, one that never
 *  closes ends the scan (nor can any opener around it), and a line of N openers
 *  costs one scan, not N (#163). */
function closeGroup(s, at, open = '(', close = ')') {
  const cache = groupMemo[open];
  let memo = cache.last?.s === s ? cache.last.memo : cache.texts.get(s);
  if (!memo) {
    if (cache.texts.size >= 64) cache.texts.clear();
    memo = new Int32Array(s.length);
    cache.texts.set(s, memo);
  }
  cache.last = { s, memo };
  if (memo[at]) return memo[at] > 0 ? memo[at] - 1 : -1;
  const pending = [at];
  let quote = null;
  for (let i = at + 1; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '\\') i++;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '`') {
      i = closeTick(s, i + 1);
      if (i === -1) break;
    } else if (ch === open) {
      const inner = memo[i];
      if (!inner) pending.push(i);
      else if (inner === -1) break;
      else i = inner - 1;
    } else if (ch === close) {
      memo[pending.pop()] = i + 1;
      if (!pending.length) return i;
    }
  }
  for (const k of pending) memo[k] = -1;
  return -1;
}

// A block's `{` stands where a command or keyword can end (`if ($x) {`,
// `} else{`, `| % {`), never inside a word (`@{u}`, `${x}`, `HEAD@{1}`); its `}`
// ends a word too. A spaceless body with a comma or `..` is a bash brace
// expansion (`{a,b}`, `{1..3}`), not a block. Both read a few characters, not
// the whole line, so a long command stays linear.
const BLOCK_BEFORE = /(?:^|[\s(){};|&%]|(?:^|[^\w-])(?:else|try|finally|do))$/i;
const BLOCK_AFTER = /^(?:$|[\s;|&)}<>]|(?:else|elseif|catch|finally|while|until)\b)/i;

/** The block opening at i — a PowerShell script block (`if (…) { … }`,
 *  `ForEach-Object { … }`) or a bash brace group (`{ a; b; }`) — as { body,
 *  end }, or null. One that never closes is no block: the clause reads on. */
function blockAt(s, i) {
  if (s[i] !== '{' || !BLOCK_BEFORE.test(s.slice(Math.max(0, i - 8), i))) return null;
  const close = closeGroup(s, i, '{', '}');
  if (close === -1) return null;
  const body = s.slice(i + 1, close);
  if (/^\S*(?:,|\.\.)\S*$/.test(body) || !BLOCK_AFTER.test(s.slice(close + 1, close + 10))) return null;
  return { body, end: close + 1 };
}

/** The substitution opening at i — `…`, $(…), and outside double quotes
 *  <(…)/>(…) — as { body, end } (end = index just past it), or null. One that
 *  never closes runs to the end of the string: a guard reads too much, never
 *  too little. */
function substitutionAt(s, i, inDouble) {
  let open = 0;
  let close = -1;
  if (s[i] === '`') [open, close] = [1, closeTick(s, i + 1)];
  else if (s[i + 1] === '(' && (s[i] === '$' || (!inDouble && (s[i] === '<' || s[i] === '>')))) {
    [open, close] = [2, closeGroup(s, i + 1)];
  } else return null;
  return close === -1 ? { body: s.slice(i + open), end: s.length } : { body: s.slice(i + open, close), end: close + 1 };
}

/** The bodies of the command substitutions a shell would run in `s`: `…`,
 *  $(…), <(…) and >(…), unquoted or inside double quotes. Single-quoted text
 *  is literal (`'$(x)'` runs nothing), as is an escaped backtick. `\$(` still
 *  counts: PowerShell, which this hook also guards, runs `"C:\x\$(…)"`. With
 *  `quotesLiteral` (an unquoted heredoc body) quote characters are plain text.
 *  Nested substitutions stay in their body for the caller's recursion. */
export function substitutions(s, quotesLiteral = false) {
  const out = [];
  let inDouble = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && (s[i + 1] === '`' || (inDouble && s[i + 1] === '"'))) i++;
    else if (!quotesLiteral && !inDouble && ch === "'") {
      const e = s.indexOf("'", i + 1);
      if (e === -1) break;
      i = e;
    } else if (!quotesLiteral && ch === '"') inDouble = !inDouble;
    else {
      const sub = substitutionAt(s, i, inDouble);
      if (!sub) continue;
      out.push(sub.body);
      i = sub.end - 1;
    }
  }
  return out;
}

/** Split a compound command into its individual clauses on unquoted
 *  separators, so a flag in one clause can't be attributed to a command in
 *  another and quoted text stays with the command that owns it. A substitution
 *  body stays whole (`echo $(a; b)` is one clause), and so does a redirection
 *  (`2>&1`, `&>f`). With `pipes`, a
 *  pipeline (`a | b`, `a |& b`) is one piece — `pipelines()`. Unbalanced
 *  quotes fall back to the plain split — never swallow the rest of the line.
 *  When `seps` is an array it is filled, parallel to the result, with the
 *  separator before each clause ('' for the first); the unbalanced-quote
 *  fallback leaves it empty. A block body (`{ … }`, see blockAt) stays whole
 *  too; when `blocks` is an array, each block in a clause is cut out to a `{}`
 *  placeholder and the array is filled, parallel to the result, with that
 *  clause's blocks as { head, body } (`head` is the clause text since the
 *  previous block: `if ($x) `, ` else `). */
export function clauses(cmd, pipes = false, seps = null, blocks = null) {
  const out = [];
  const before = [];
  const found = [];
  let own = [];
  let sep = '';
  let cur = '';
  let mark = 0; // where cur's text since its last block starts
  let quote = null;
  let block;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    const sub = quote === "'" ? null : substitutionAt(cmd, i, quote === '"');
    if (ch === '\\' && cmd[i + 1] === '`') {
      cur += ch + cmd[++i];
    } else if (!quote && ch === '\\' && cmd[i + 1] === '\n' && cmd[i - 1] !== '\\') {
      // A line continuation: the shell drops the backslash-newline and reads
      // one line, so `gate \` then `| grep ok` is still one pipeline (#326).
      // A `\\` before the newline is an escaped backslash, and the newline
      // still ends the clause.
      cur += ' ';
      i++;
    } else if (sub) {
      cur += cmd.slice(i, sub.end);
      i = sub.end - 1;
    } else if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else if (ch === quote) quote = null;
    } else if (ch === '{' && (block = blockAt(cmd, i))) {
      if (blocks) {
        own.push({ head: cur.slice(mark), body: block.body });
        cur += '{}';
        mark = cur.length;
      } else cur += cmd.slice(i, block.end);
      i = block.end - 1;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '&' && cmd[i + 1] !== '&' && (/[<>]/.test(cmd[i - 1]) || cmd[i + 1] === '>')) {
      cur += ch;
    } else if (ch === '|' && cmd[i - 1] === '>' && cmd[i - 2] !== '\\') {
      // `>|` is a clobbering redirect, not a pipe. After a `\` it splits as a
      // pipe either way, which errs safe: the spawn's `\\`-to-`\` collapse
      // makes the escape unknowable, and a split reads the command after it.
      cur += ch;
    } else if (pipes && ch === '|' && cmd[i + 1] !== '|') {
      cur += ch;
      if (cmd[i + 1] === '&') cur += cmd[++i];
    } else if (/[;&|\n]/.test(ch)) {
      let kind = ch;
      if ((ch === '&' || ch === '|') && cmd[i + 1] === ch) kind = ch + cmd[i++ + 1];
      // `a &` then a newline: the clause after the dropped empty one still follows a `&`.
      const afterAmp = sep === '&' && !cur.trim() && /^[;\n]$/.test(kind);
      out.push(cur);
      before.push(sep);
      found.push(own);
      sep = afterAmp ? '&' : kind;
      cur = '';
      mark = 0;
      own = [];
    } else cur += ch;
  }
  if (quote) return cmd.split(pipes ? /\|\||&&|(?<![<>|])&(?!>)|[;\n]/ : /\|\||&&|(?<![<>])&(?!>)|[;|\n]/).map((c) => c.trim()).filter(Boolean);
  out.push(cur);
  before.push(sep);
  found.push(own);
  const keep = out.map((c) => c.trim());
  if (seps) keep.forEach((c, k) => c && seps.push(before[k]));
  if (blocks) keep.forEach((c, k) => c && blocks.push(found[k]));
  return keep.filter(Boolean);
}

// How deep commands() follows blocks, groups, substitutions and shell strings
// into each other (#167). Each level re-reads its body and recurses, so a
// deeper line costs quadratic time and overflows the stack; real commands
// nest a few levels.
const MAX_NESTING = 100;
let nesting = 0;

/** A command the guard can't read: the hook blocks it unread, with this
 *  reason, rather than judge a guess. */
export class UnreadableError extends Error {}

/** A line nested past MAX_NESTING. */
export class NestingError extends UnreadableError {
  constructor() {
    super(`This command nests blocks, groups or substitutions more than ${MAX_NESTING} levels deep, deeper than the guard reads, so it is blocked unread (#167). Flatten the nesting.`);
  }
}

/** The pipelines of a compound command: clauses that keep `|` inside. */
const pipelines = (cmd, seps = null) => clauses(cmd, true, seps);

/** Where the substitution opening a word piece at s[i] ends (just past its
 *  close), or -1: a closed $(…) in any shell, and outside PowerShell a closed
 *  `…` or <(…)/>(…). A shell reads it as part of the word, spaces and all. */
function wordSpanEnd(s, i, tool) {
  const ps = tool === 'PowerShell';
  let close = -1;
  if (s[i] === '`' && !ps) close = closeTick(s, i + 1);
  else if (s[i + 1] === '(' && (s[i] === '$' || (!ps && (s[i] === '<' || s[i] === '>')))) close = closeGroup(s, i + 1);
  return close === -1 ? -1 : close + 1;
}

/** A clause's words, both ways at once: `plain` with quotes removed and `raw`
 *  with them kept, index for index. Adjacent pieces (a"b"c, @'…'@) are one
 *  word, and so is a closed substitution with the text around it
 *  (`x=$(a b)`), as the shell reads it (wordSpanEnd). Under Bash a backslash
 *  quotes the next character, so `plain` drops it: unquoted always (`g\it` is
 *  git, `a\ b` one word, `C:\a\b` is `C:ab` as bash reads it, #440), in double
 *  quotes only before $ ` " \ and newline. Other shells keep every backslash.
 *  Unbalanced quotes: plain whitespace split. */
function scanWords(clause, tool = null) {
  const bash = tool === 'Bash';
  const plain = [];
  const raw = [];
  let p = null; // the word being read, or null between words
  let r = '';
  for (let i = 0; i < clause.length; ) {
    const ch = clause[i];
    if (/\s/.test(ch)) {
      if (p !== null) plain.push(p), raw.push(r);
      p = null;
      i++;
      continue;
    }
    if (p === null) {
      p = '';
      r = '';
    }
    if (ch === "'") {
      const e = clause.indexOf("'", i + 1);
      if (e === -1) return { plain: clause.split(/\s+/).filter(Boolean), raw: clause.split(/\s+/).filter(Boolean) };
      p += clause.slice(i + 1, e);
      r += clause.slice(i, e + 1);
      i = e + 1;
    } else if (ch === '"') {
      let j = i + 1;
      let body = '';
      for (; j < clause.length && clause[j] !== '"'; j++) {
        if (clause[j] === '\\' && j + 1 < clause.length) {
          const n = clause[++j];
          body += bash && /[$`"\\\n]/.test(n) ? (n === '\n' ? '' : n) : `\\${n}`;
        } else body += clause[j];
      }
      if (j >= clause.length) return { plain: clause.split(/\s+/).filter(Boolean), raw: clause.split(/\s+/).filter(Boolean) };
      p += body;
      r += clause.slice(i, j + 1);
      i = j + 1;
    } else if (bash && ch === '\\' && i + 1 < clause.length) {
      const n = clause[i + 1];
      p += n === '\n' ? '' : n;
      r += ch + n;
      i += 2;
    } else {
      const end = wordSpanEnd(clause, i, tool);
      const piece = clause.slice(i, end === -1 ? i + 1 : end);
      p += piece;
      r += piece;
      i += piece.length;
    }
  }
  if (p !== null) plain.push(p), raw.push(r);
  return { plain, raw };
}

/** A clause's words with quotes removed (scanWords). With `raw`, the same
 *  words keep their quotes (rule 12 reads which text a quote holds). `tool`
 *  is the shell reading them (newScope). */
const words = (clause, raw = false, tool = null) => scanWords(clause, tool)[raw ? 'raw' : 'plain'];

/** A redirect word, read off its raw (quoted) text: an optional group or
 *  negation lead the walk reads (`(`, `{`, `!`), the operator — `[n]>`,
 *  `[n]>>`, `[n]<`, `[n]>|`, `[n]>&m`, `[n]<&m`, `&>`, `&>>`, `<<<` — and its
 *  target, attached or (when empty) the next word. Not a heredoc's `<<` (its
 *  body is stripped before), nor a <(…)/>(…) process substitution. */
const REDIRECT = /^([({!]*)(?:\d*(?:>>|>\||>&|<&|<<<|>|<(?!<))|&>>?)(?!\()([\s\S]*)$/;

/** A clause's words as the shell runs them: words() less every redirect and
 *  its target, wherever it stands (`>log git push`, `git >log push`, `exec
 *  2>/dev/null git push`). A redirect names no command, so it can't hide the
 *  command word. */
function callWords(clause, tool = null, raw = false) {
  const { plain, raw: raws } = scanWords(clause, tool);
  const out = [];
  for (let i = 0; i < raws.length; i++) {
    const m = REDIRECT.exec(raws[i]);
    if (!m) out.push(raw ? raws[i] : plain[i]);
    else {
      if (m[1]) out.push(m[1]);
      if (!m[2]) i++;
    }
  }
  return out;
}

/** Re-wrap substitution bodies as `$(…)` text, so a scrubbed payload keeps
 *  what the shell would still run in it. */
const keepSubs = (bodies) => bodies.map((b) => `$(${b})`).join(' ');

/** Replace quoted `-m`/`--message` payloads with a placeholder. Commit-message
 *  prose is not a command: `git commit -m "handle .env loading"` stages nothing.
 *  A double-quoted payload's substitutions do run, so they are kept. */
export function stripMessages(cmd) {
  return cmd
    .replace(/(-m|--message)(=|\s+)("(?:[^"\\]|\\.)*")/g, (_, flag, __, q) => `${flag} "MSG${keepSubs(substitutions(q))}"`)
    .replace(/(-m|--message)(=|\s+)'(?:[^'\\]|\\.)*'/g, "$1 'MSG'");
}

/** Drop heredoc bodies: text written into a file is not a command, and a body
 *  that mentions `git commit` must not trip the branch rules. The opening line
 *  stays, so the command that consumes the heredoc is still checked. A body fed
 *  to a shell (`bash <<EOF`) runs as commands and is kept. A body fed to another
 *  interpreter (`node - <<'EOF'`) is that language's code, not shell: its JS
 *  template literals or markdown backticks are not substitutions. An unquoted
 *  delimiter (`<<EOF`, not `<<'EOF'`) makes the shell expand the body's
 *  substitutions before any consumer sees it, so those are kept as a line of
 *  their own. */
export function stripHeredocs(cmd) {
  const lines = cmd.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    const m = line.match(/<<(-?)\s*(["']?)([\w.-]+)\2/);
    if (!m) continue;
    // The heredoc's consumer is the command of the clause holding the `<<`
    // (so `cat > run.sh <<EOF` is cat, not sh; `timeout 60 bash <<EOF` is bash).
    const consumer = commandName(unwrapCommand(callWords(clauses(line.slice(0, m.index)).pop() || ''))[0] ?? '');
    if (shellTool(consumer) || /^cmd$/i.test(consumer)) continue;
    const end = lines.findIndex((l, j) => j > i && (m[1] ? l.replace(/^\t+/, '') : l) === m[3]);
    if (end === -1) continue; // unterminated — leave it for the rules to read
    const subs = m[2] ? [] : substitutions(lines.slice(i + 1, end).join('\n'), true);
    if (subs.length) out.push(keepSubs(subs));
    out.push(lines[end]);
    i = end;
  }
  return out.join('\n');
}

/** Everything the rules should NOT read as command text. */
export function scrub(raw) {
  return stripMessages(stripHeredocs(raw));
}

/** Expand a leading `~` — Git Bash paths reach the hook unexpanded. */
function expandHome(p) {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

/** Is a gate command among `cmds` piped onward? Rule 3's test. A later stage
 *  counts through its own chain too, so a call inside `| bash -c "…"` or
 *  `| eval …` masks the gate like a bare `| tail`. */
function gatePiped(cmds) {
  const masked = (g) => stagesOf(g).some((s) => cmds.some((t) => stagesOf(t).some((u) => u.pipe === s.pipe && u.seg > s.seg)));
  return cmds.some((g) => isGate(g) && masked(g));
}

/** The static rules (1-4, 12) on one command. `tool` is the payload's
 *  tool_name: only off Bash are `sc`/`ac` PowerShell's content-cmdlet aliases
 *  (in Git Bash, `sc` is Windows' sc.exe); null (no tool, as in a replay)
 *  reads them as aliases. It is also the shell the command is parsed in (newScope). */
export function staticCheck(raw, cwd = null, tool = null) {
  if (!raw) return null;

  const cmd = scrub(raw);

  // 1. git add -A/--all/. and git commit -a/--all, any flag order/combination,
  //    in a shared checkout — read off parsed git calls, so an `-A` on another
  //    command (grep -A 3, tar -A) or inside quoted text is not a hit. The
  //    bare-`.` check wants `.` (or `./`) as a whole argument: `.env`,
  //    `.github/…` and `./src/x.ts` are specific paths, not the whole tree.
  //    `git add -N .` (intent to add) stages no content; `-N -A` still sweeps
  //    every tracked change, so only the bare `.` is exempt. An xargs-fed
  //    `git add` takes its paths from a listing on stdin: a sweep too (#327).
  //    A call past a failed cd is judged in every dir it may run in (#382).
  const calls = gitCalls(cmd, cwd, tool);
  const where = ' in a shared checkout: it carries concurrent sessions\' in-flight files. Stage explicit paths, or run it in a worktree named by a literal cd or git -C path.';
  for (const { sub, args, repo, alts, xargs } of calls) {
    const intent = args.some((a) => a === '--intent-to-add' || /^-[a-zA-Z]*N[a-zA-Z]*$/.test(a));
    let what = null;
    if (sub === 'add' && xargs && !intent) what = 'xargs git add';
    else if (sub === 'add' && args.some((a) => a === '--all' || /^-[a-zA-Z]*A[a-zA-Z]*$/.test(a))) what = 'git add -A/--all';
    else if (sub === 'add' && !intent && args.some((a) => a === '.' || a === './')) what = 'git add .';
    else if (sub === 'commit' && args.some((a) => a === '--all' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(a))) what = 'git commit -a/--all';
    if (what && [repo, ...alts].some(sharedCheckout)) return `${what} is banned${where}`;
  }

  // 2. env files into git — an argument of a git add/commit call, not a mention
  const isEnv = (a) => /(?:^|[/\\=])\.env(?:\.[\w-]+)*$/.test(a) && !/\.env\.(?:example|sample|template)$/.test(a);
  if (calls.some(({ sub, args }) => (sub === 'add' || sub === 'commit') && args.some(isEnv))) {
    return 'Refusing to stage/commit a .env file (secrets). Only .env.example belongs in git.';
  }

  // 3. gate output piped onward — a gate command, by command word, with any
  //    command after it in the same pipeline (tail, head, grep, tee… all mask
  //    it), or after the group or shell line it runs in (inStage)
  const cmds = commands(cmd, newScope(null, tool));
  if (gatePiped(cmds)) {
    return 'A pipe after a gate reports the pipe\'s exit code, not the gate\'s. Run the gate unpiped and read its exit code: redirect it to a log, echo the rc, then filter the log (`<gate> > "$TMPDIR/gate.log" 2>&1; echo rc=$?; tail -n 20 "$TMPDIR/gate.log"`).';
  }

  // 4. PowerShell content cmdlets mangle UTF-8 (mojibake / BOM) — as a command,
  //    not as a word someone greps for; their sc/ac aliases only off Bash
  const content = tool === 'Bash' ? /^(?:Set-Content|Out-File|Add-Content)$/i : /^(?:Set-Content|Out-File|Add-Content|sc|ac)$/i;
  if (cmds.some(({ cmd: c }) => content.test(c))) {
    return 'PowerShell Set-Content/Out-File/Add-Content mojibake UTF-8 text. Use the Edit/Write tools for file mutations.';
  }

  // 12. a node eval script the caller's shell substitutes into (#258)
  return evalSubstitution(cmds);
}

/** Rule 1's test: can a whole-tree sweep in `repo` take another session's
 *  files? Yes in a main checkout under the workspace root. No in a linked
 *  worktree (its `.git` is a file) or a repo outside the workspace (a temp
 *  repo). Failing closed, a dir the guard can't resolve (null, UNKNOWN_DIR)
 *  or place in any repo counts as shared: a cheap literal path proves it. */
function sharedCheckout(repo) {
  const top = typeof repo === 'string' ? toplevel(repo) : null;
  if (!top) return true;
  const rel = relative(workspaceRoot(), top.dir);
  return top.git.isDirectory() && !rel.startsWith('..') && !isAbsolute(rel);
}

/** The repo `dir` sits in: the first dir up from it holding a `.git`, with that
 *  entry's stat (a directory in a main checkout, a file in a linked worktree),
 *  or null when no dir up to the root holds one. */
function toplevel(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    try {
      return { dir: d, git: statSync(join(d, '.git')) };
    } catch {
      // no .git here: look one level up
    }
    if (dirname(d) === d) return null;
  }
}

/** `p` with junctions and symlinks resolved, or as given when it doesn't exist. */
function real(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

/** 7. The billed model a shell-launched `claude` would run on, or null. `claude`
 *  must be its own token (so `claude-config`, `~/.claude/`, `claude.ai` never
 *  match); the model can come from the flag or from an env var set in any
 *  clause (`$env:ANTHROPIC_MODEL = 'fable'; claude -p …` splits across two). */
export function billedLaunch(raw) {
  if (!raw) return null;
  const cmd = scrub(raw);
  if (!/(?:^|[\s"'&;|(/\\])claude(?:\.exe|\.cmd)?(?=[\s"')]|$)/i.test(cmd)) return null;
  const flag = cmd.match(/--model(?:=|\s+)["']?([^\s"';|&]+)/gi) || [];
  const env = cmd.match(/[A-Z_]*MODEL\s*=\s*["']?([^\s"';|&]+)/gi) || [];
  const hit = [...flag, ...env].find((m) => BILLED_MODEL.test(m.toLowerCase()));
  if (!hit) return null;
  return hit.toLowerCase().match(/[^\s"'=]*(?:fable|mythos)[^\s"']*/)[0];
}

/** A command word's name, as every rule matches it: its basename, less a
 *  `.exe` (`C:/…/git.exe` is git). Windows finds a command whatever its
 *  case, in Git Bash as in PowerShell (`GIT`, `Git.EXE`), so the rules match
 *  names case-insensitively; shell keywords and builtins keep their case. */
const commandName = (word) => word.split(/[/\\]/).pop().replace(/\.exe$/i, '');

/** Commands that run the rest of their words as a command (`timeout 60 git
 *  push`, `env -u X git push`, `nohup git push`, `time (…)`, `command git
 *  push`, `exec -a n git push`, `builtin command git push`), by name: the
 *  short options that take a value (`value`; in a cluster the first one takes
 *  the rest of it, or the next word), the short options after which nothing
 *  runs (`lookup`: `command -v`, `-pV`), every long option (`long`, matched
 *  by its name or any unique abbreviation of it, as getopt_long does), marked
 *  `=` when it takes a value and `!` when nothing runs after it, the option
 *  whose value is itself the command line, split (`split`: env -S /
 *  --split-string), the option whose value is the dir the call runs in
 *  (`chdir`: env -C / --chdir), and how many words come before the command
 *  (`args`: timeout's duration). Any other option takes no value. `bash`
 *  marks a bash builtin, which PowerShell doesn't have: there `command` is
 *  Get-Command and `exec`/`builtin` don't exist, so none runs the words after
 *  it; `builtin` runs only a builtin (`runs`: the ones that run or move
 *  something), so `builtin git push` runs nothing. The prefixes real sessions
 *  use (#239; #291 cut the rest; #420 added the bash builtins; #427 scoped
 *  them). Prefix names match in any case, like command names. */
const PREFIX = new Map(
  Object.entries({
    nohup: { long: 'help! version!' },
    time: { value: 'fo', long: 'append format= help! output= portability quiet verbose version!' },
    env: {
      value: 'aCPSu',
      split: ['S', 'split-string'],
      chdir: ['C', 'chdir'],
      long: 'argv0= block-signal chdir= debug default-signal help! ignore-environment ignore-signal list-signal-handling null split-string= unset= version!',
    },
    timeout: { value: 'ks', long: 'foreground help! kill-after= preserve-status signal= verbose version!', args: 1 },
    command: { lookup: 'vV', long: 'help!', bash: true },
    exec: { value: 'a', long: 'help!', bash: true },
    builtin: { long: 'help!', bash: true, runs: /^(?:command|exec|eval|builtin|cd|pushd|popd|source|\.)$/ },
  }),
);

/** GNU env's escapes in an -S string (`\t` and the like stay in the word). */
const ENV_ESCAPE = { t: '\t', n: '\n', r: '\r', f: '\f', v: '\v' };

/** The words GNU env -S splits `s` into: whitespace and, outside double
 *  quotes, `\_` separate words (in them `\_` is a space); quotes group;
 *  `\\` `\"` `\'` `\$` `\#` give the character, `\t` `\n` `\r` `\f` `\v` the
 *  control character inside the word, and `\c` ends the string. In single
 *  quotes only `\\` and `\'` are escapes. */
function envSplit(s) {
  const out = [];
  let cur = null;
  let quote = null;
  const add = (t) => (cur = (cur ?? '') + t);
  const end = () => {
    if (cur !== null) out.push(cur);
    cur = null;
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else add(ch === '\\' && (s[i + 1] === '\\' || s[i + 1] === "'") ? s[++i] : ch);
    } else if (ch === '\\' && i + 1 < s.length) {
      const n = s[++i];
      if (n === 'c') break;
      if (n === '_' && !quote) end();
      else add(n === '_' ? ' ' : ENV_ESCAPE[n] ?? n);
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else add(ch);
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      add('');
    } else if (/\s/.test(ch)) end();
    else add(ch);
  }
  end();
  return out;
}

/** The words of the call a prefix command (PREFIX) runs, or null when `w`
 *  doesn't start with one, or its options or `tool` (a bash builtin under
 *  PowerShell; `builtin` before a non-builtin) run nothing (`timeout
 *  --help`, `command -v git`). A bare `exec` (`exec >log 2>&1`, its redirects
 *  already cut by callWords) runs no command. env -S's string stands in,
 *  split (envSplit), for the option that carried it, and env reads its
 *  options again from there, as GNU env does (`env -S '-i FOO=1 git push'`).
 *  env -C's dir, as given, lands in `moved.chdir` (the last one wins). */
function prefixRead(w, tool = null, moved = {}) {
  const spec = PREFIX.get(commandName(w[0] ?? '').toLowerCase());
  if (!spec || (spec.bash && tool === 'PowerShell')) return null;
  const [splitShort, splitLong] = spec.split ?? [];
  const [chdirShort, chdirLong] = spec.chdir ?? [];
  // Re-read `w` with word k replaced by `keep` and the split line `line`, resuming at word `next`.
  const split = (k, keep, line, next) => prefixRead([w[0], ...w.slice(1, k), ...keep, ...envSplit(line ?? ''), ...w.slice(next)], tool, moved);
  let k = 1;
  for (; k < w.length && w[k].startsWith('-'); k++) {
    const a = w[k];
    if (a === '--') {
      k++;
      break;
    }
    if (a.startsWith('--')) {
      const [name, attached] = a.slice(2).split(/=(.*)/s);
      // As getopt_long reads it: the exact name, else the one long option the word
      // abbreviates (`--spl`). An ambiguous one (`env --i`) makes the real command
      // run nothing; it is read past as a flag, so the words after it stay read.
      const longs = spec.long.split(' ').map((x) => [x.replace(/[=!]$/, ''), x]);
      const hits = longs.filter(([n]) => n.startsWith(name));
      const [long, o] = longs.find(([n]) => n === name) ?? (hits.length === 1 ? hits[0] : []);
      if (o?.endsWith('!')) return null;
      if (long !== undefined && long === splitLong) return split(k, [], attached ?? w[k + 1], attached === undefined ? k + 2 : k + 1);
      if (long !== undefined && long === chdirLong) moved.chdir = attached ?? w[k + 1];
      if (o?.endsWith('=') && attached === undefined) k++;
    } else {
      const flags = a.slice(1);
      const j = [...flags].findIndex((ch) => spec.value?.includes(ch));
      const own = j === -1 ? flags : flags.slice(0, j); // the cluster's flags before any value
      if ([...own].some((ch) => spec.lookup?.includes(ch))) return null;
      if (j !== -1 && flags[j] === splitShort) {
        const attached = j < flags.length - 1;
        return split(k, own ? [`-${own}`] : [], attached ? flags.slice(j + 1) : w[k + 1], attached ? k + 1 : k + 2);
      }
      if (j !== -1 && flags[j] === chdirShort) moved.chdir = j < flags.length - 1 ? flags.slice(j + 1) : w[k + 1];
      if (j !== -1 && j === flags.length - 1) k++;
    }
  }
  const run = w.slice(k + (spec.args ?? 0));
  return spec.runs && !spec.runs.test(run[0] ?? '') ? null : run;
}

/** A call's real command words: past the wrappers (an env assignment, a
 *  subshell opener) and the prefix commands (`timeout 5`). */
function unwrapCommand(w) {
  for (let run; w.length; w = run) {
    if (WRAPPER.test(w[0])) run = w.slice(1);
    else if (!(run = prefixRead(w))) break;
  }
  return w;
}

/** The prefix commands (PREFIX's names, lowercase) a clause — one pipeline
 *  stage, as clauses() cuts it — runs its call through, outermost first, past
 *  wrappers (`(`, `{`, `!`, keywords, assignments) and redirects: `timeout 60
 *  env X=1 git push` → timeout, env. One whose options run nothing (`command
 *  -v x`, `builtin git push`) is still named. Read-only, for guard-replay
 *  --prefixes (#420). */
export function prefixCommands(clause) {
  const out = [];
  for (let w = callWords(clause), run; w.length; w = run) {
    const head = w[0].replace(/^[({!]+/, '');
    if (!head || WRAPPER.test(head)) run = w.slice(1);
    else if (PREFIX.has(commandName(head).toLowerCase())) {
      out.push(commandName(head).toLowerCase());
      run = prefixRead([head, ...w.slice(1)]) ?? [];
    } else break;
  }
  return out;
}

/** Mark `cs`, emitted from a body or shell line run as pipeline stage
 *  `stage` ({ pipe, seg }), as inside it: each call's chain of enclosing
 *  stages (`outer`) ends there, so rule 3 sees the pipeline around a group
 *  or a shell's -c line. */
function inStage(cs, stage) {
  for (const c of cs) {
    let s = c;
    while (s.outer) s = s.outer;
    if (s !== stage) s.outer = stage;
  }
  return cs;
}

/** A call and the stages enclosing it, innermost first (inStage). */
const stagesOf = (call) => {
  const out = [];
  for (let s = call; s; s = s.outer) out.push(s);
  return out;
};

// ---- 12. an eval script the caller's shell substitutes into (#258) ---------

/** Runtimes whose inline script rule 12 reads. */
const EVAL_RUNTIME = /^(?:node|nodejs|bun|deno)$/i;
/** node's and bun's options that hand over the script: as the next word, or attached. */
const NODE_EVAL = /^(?:-[ep]|-pe|-ep|--eval|--print)$/;
const NODE_EVAL_ATTACHED = /^--(?:eval|print)=/;
/** Options that take the next word as their value, so it is no script file. */
const NODE_VALUE = /^(?:-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--input-type|--env-file|--title)$/;
const DENO_VALUE = /^(?:-c|--config|--ext|--import-map|--location|--seed|--cert|--lock)$/;

const EVAL_SUBSTITUTION_REASON =
  "This node/bun/deno eval script holds a backtick or `$(` the shell substitutes before the runtime starts: a JS template literal runs as a shell command (#258). Single-quote the script (`node -e '…'`), passing any shell value as an argument (`node -e '…process.argv[1]…' \"$(…)\"`), or Write it to a file with the Write tool and run that.";

/** Where a node/bun/deno call's inline script is among its words `w`, or -1:
 *  the word after -e/--eval/-p/--print (`-pe` too), the flag word itself
 *  when the script is attached (`--eval=…`), or deno eval's first operand.
 *  node's and bun's options end at their first operand, a script file (or
 *  bun's subcommand), whose arguments are its own. */
function evalScriptAt(w) {
  const deno = /^deno$/i.test(commandName(w[0]));
  if (deno && w[1] !== 'eval') return -1;
  for (let k = deno ? 2 : 1; k < w.length; k++) {
    const a = w[k];
    if (a === '--') return deno && k + 1 < w.length ? k + 1 : -1;
    if (!a.startsWith('-')) return deno ? k : -1;
    if (deno) {
      if (DENO_VALUE.test(a)) k++;
    } else if (NODE_EVAL_ATTACHED.test(a)) return k;
    else if (NODE_EVAL.test(a)) return k + 1 < w.length ? k + 1 : -1;
    else if (NODE_VALUE.test(a)) k++;
  }
  return -1;
}

/** Does `word` (a word as the shell reads it, quotes kept) run a command
 *  substitution in `shell` before its command starts? bash runs a backtick or
 *  `$(` outside single quotes that no backslash escapes; PowerShell runs a
 *  `$(` subexpression outside single quotes that no backtick escapes (its
 *  escape char: a backtick runs nothing there, and a backslash escapes
 *  nothing). No shell (a replay) reads it both ways. */
function runsSubstitution(word, shell) {
  if (!shell) return runsSubstitution(word, 'Bash') || runsSubstitution(word, 'PowerShell');
  const ps = shell === 'PowerShell';
  let quote = null;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === (ps ? '`' : '\\')) i++;
    else if (ch === "'" && !quote) quote = ch;
    else if (ch === '"') quote = quote ? null : ch;
    else if (ch === '`' || (ch === '$' && word[i + 1] === '(')) return true;
  }
  return false;
}

/** 12. A node/bun/deno call whose inline script holds a substitution its
 *  shell runs first (`node -e "x = `rm -f y`"`, `node -p "$(x)"`) — the
 *  #249 probe incident: a JS template literal ran as shell commands. Read off
 *  parsed calls, so through wrappers, prefixes, groups and a shell's -c line;
 *  the script is found among the call's clause words with their quotes
 *  (the call's words are the clause's last ones). */
function evalSubstitution(calls) {
  for (const call of calls) {
    if (!EVAL_RUNTIME.test(call.cmd)) continue;
    const j = evalScriptAt(call.words);
    if (j === -1) continue;
    const plain = callWords(call.text, call.tool);
    const raws = callWords(call.text, call.tool, true);
    // A group's closing `)` may stand as a last word of its own, cut off the call's.
    const at = [0, 1].map((cut) => plain.length - cut - call.words.length).find((i) => i >= 0 && plain[i].replace(/^[({!]+/, '') === call.words[0]);
    if (at !== undefined && runsSubstitution(raws[at + j], call.tool)) return EVAL_SUBSTITUTION_REASON;
  }
  return null;
}

/** Words that only wrap the real command (subshell/group openers, env
 *  assignments, shell keywords); a prefix command is PREFIX's. */
const WRAPPER = /^(?:[({!]+|\w+\+?=.*|\$env:\w+=.*|then|do|else|elif|if|while|until)$/i;
const LOCATION = /^(?:cd|chdir|sl|set-location|pushd|push-location|popd|pop-location)$/i;
const POP_LOCATION = /^(?:popd|pop-location)$/i;
const POSIX_SHELL = /^(?:bash|sh)$/i;
const EVAL = /^(?:eval|iex|invoke-expression)$/i;

/** The words of the command line a shell call runs, or null (#92): eval/iex's
 *  words, iex maybe after -Command; a POSIX shell's after a -c flag, alone or
 *  in a cluster (`bash -lc`), the first word the line and the rest its $0 and
 *  args; PowerShell's after -Command or -c. The shapes real sessions use
 *  (#291 cut the readers for every other shell and spelling). */
function shellLine(cmd, w) {
  if (EVAL.test(cmd)) {
    const line = w.slice(/^-c/i.test(w[1] ?? '') ? 2 : 1);
    return line.length ? line : null;
  }
  const tool = shellTool(cmd);
  const flag = tool === 'Bash' ? /^-[a-zA-Z]*c[a-zA-Z]*$/ : tool === 'PowerShell' ? /^-c(?:ommand)?$/i : null;
  const at = flag ? w.findIndex((a, j) => j > 0 && flag.test(a)) : -1;
  return at === -1 || at + 1 === w.length ? null : w.slice(at + 1);
}

// A PowerShell block head whose condition runs as a command (#214): the text in
// its parens. Its calls are read from the head, not off the clause's words.
const CONDITION_HEAD = /^(if|elseif|while)\s*\(([\s\S]*)\)$/i;
// A block head that is a print command with plain args: the block is one more arg.
const PRINTED = /^(?:echo|printf|write|write-output|write-host)(?:\s[^()$@;&|<>`]*)?$/i;
// A case arm's pattern word: `a)`, `(a)`, `a|b)`, `*)`, never fi)/done)/esac).
const CASE_PATTERN = /^\(?(?!(?:esac|fi|done)\)+$)[^()]+\)$/;
const GIT_OPT_WITH_ARG = /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)$/;
/** The dir a cd to `p` from `dir` lands in, read only from a literal target
 *  (#368): a path, null (a relative target with no cwd: no info) or
 *  UNKNOWN_DIR (`cd -`, a target holding a variable or a substitution, a
 *  drive-relative `C:x` — Git Bash's reading of an unquoted `C:\a\b`, whose
 *  dir hangs on drive state the guard doesn't track (#440) — or a
 *  relative target from an unknown dir). `~` expands, and so does a leading
 *  `$HOME`, `${HOME}`, `$USERPROFILE` or `$env:USERPROFILE` — no other
 *  variable. On Windows a Git Bash `/c/…` (or bare `/c`) is the drive path
 *  `C:/…`, which git -C can open. */
const toDir = (dir, p) => {
  if (p === '-') return UNKNOWN_DIR;
  p = p.replace(/^(?:\$HOME|\$\{HOME\}|\$USERPROFILE|\$env:USERPROFILE)(?=[/\\]|$)/, '~');
  if (/[$`]/.test(p)) return UNKNOWN_DIR;
  if (/^[A-Za-z]:(?![\\/])/.test(p)) return UNKNOWN_DIR;
  let e = expandHome(p);
  if (process.platform === 'win32') e = e.replace(/^\/([a-zA-Z])(?:\/|$)/, (_, d) => `${d.toUpperCase()}:/`);
  if (isAbsolute(e)) return e;
  return typeof dir === 'string' ? resolve(dir, e) : dir;
};

/** Path `p` as the shell running `tool` reads it: on win32 every shell but
 *  PowerShell is Git Bash, whose `/tmp` is a mount of the user's temp dir
 *  (os.tmpdir()), not `C:\tmp` (#419). Rule 13's file reads only: a cd's
 *  target is left to toDir. */
const gitBashTmp = (p, tool) =>
  process.platform === 'win32' && tool !== 'PowerShell' ? p.replace(/^\/tmp(?=\/|$)/, () => tmpdir().replace(/\\/g, '/')) : p;

/** Where a cd/Set-Location/pushd/popd clause with `args` leaves `dir`. A popd
 *  lands where the guard doesn't track, and so does any option but bash's
 *  -L/-P/-e/-@ and PowerShell's -Path/-LiteralPath (whose value is the
 *  target). With no target, cd goes home, pushd swaps with a dir the guard
 *  doesn't track, and Set-Location/Push-Location stay. */
function moveTo(dir, cmd, args) {
  if (POP_LOCATION.test(cmd)) return UNKNOWN_DIR;
  let path;
  for (let i = 0; i < args.length && path === undefined; i++) {
    const a = args[i];
    if (a === '--' || /^-(?:path|literalpath|lp)$/i.test(a)) path = args[++i];
    else if (/^-[LPe@]+$/.test(a)) continue;
    else if (a.startsWith('-') && a !== '-') return UNKNOWN_DIR;
    else path = a;
  }
  if (path !== undefined) return toDir(dir, path);
  return /^cd$/i.test(cmd) ? homedir() : /^pushd$/i.test(cmd) ? UNKNOWN_DIR : dir;
}

/** Can a cd enter `p`: a dir now, or one a mkdir earlier in the line makes
 *  (`made`), or an ancestor of one (#382). */
function enterable(p, made) {
  try {
    if (statSync(p).isDirectory()) return true;
  } catch {
    // not there now: maybe made earlier in the line
  }
  return made.some((m) => {
    const rel = relative(p, m);
    return !rel.startsWith('..') && !isAbsolute(rel);
  });
}

/** `dirs` without `dir` and without repeats. */
const otherDirs = (dir, dirs) => [...new Set(dirs)].filter((d) => d !== dir);

/** A `||` branch that ends the shell: its last command an exit, alone or in a
 *  `{ … }` group (a `( … )` exit ends only its subshell; `return` ends only a
 *  function, and at top level of `bash -c` fails and runs on). */
const ENDS_SHELL = /(?:^|[;\n{]\s*)exit(?:\s+[\w$-]+)?\s*;?\s*\}?$/;
const WORKTREE_ADD_VALUE = /^(?:-b|-B|--reason)$/;
const CLONE_VALUE = /^(?:-o|--origin|-b|--branch|-u|--upload-pack|--reference|--reference-if-able|--separate-git-dir|--depth|--shallow-since|--shallow-exclude|-c|--config|--template|-j|--jobs|--filter|--server-option|--bundle-uri|--ref-format)$/;

/** `args` less options, and the value each `value` option takes. */
function operands(args, value) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') return [...out, ...args.slice(i + 1)];
    if (value.test(args[i])) i++;
    else if (!args[i].startsWith('-')) out.push(args[i]);
  }
  return out;
}

/** The dirs a call run from `dir` creates, as far as its words are literal
 *  (#382): mkdir/md's operands, `git worktree add`'s path and `git clone`'s
 *  explicit dir. `worktree.mjs new` is not read: its path (workspace
 *  `.worktrees/<repo>-<slug>`) sits in no repo at hook time, where rule 1
 *  fails closed whether or not the cd is read as failed. */
function madeBy(cmd, w, dir) {
  if (/^(?:mkdir|md)$/i.test(cmd)) return w.slice(1).filter((a) => !a.startsWith('-')).map((a) => toDir(dir, a));
  if (!/^git$/i.test(cmd)) return [];
  const { sub, args, repo } = gitCall(w, dir);
  const path =
    sub === 'worktree' && args[0] === 'add' ? operands(args.slice(1), WORKTREE_ADD_VALUE)[0] : sub === 'clone' ? operands(args, CLONE_VALUE)[1] : undefined;
  return path === undefined ? [] : [toDir(repo, path)];
}

/** A copy of `scope` for a substitution, which runs in a subshell: its cd moves the copy only. */
const scopeCopy = (scope) => ({ ...scope });

/** A walk's starting scope: the dir, and `tool`, the shell that runs the text:
 *  'Bash', 'PowerShell', or null when unknown (where the two disagree on
 *  whether a cd outlives a ( … ) group or a pipeline stage, it leaves the dir
 *  unknown). `alts` are the other dirs the shell may be in (#382): a cd to a
 *  literal target that is no dir fails and leaves the shell where it was.
 *  `stay` holds those dirs until a separator other than `&&` ends the chain
 *  the failed cd heads (what `&&` joins runs only if the cd worked);
 *  `stayCond` marks a cd that is an if/elif/while condition. `made` lists
 *  the dirs a call earlier in the line creates (madeBy), shared with every
 *  nested scope (`from` passes `alts` and `made` into a shell line). */
const newScope = (cwd, tool = null, from = {}) => ({ dir: cwd || null, tool, alts: from.alts ?? [], stay: null, stayCond: false, made: from.made ?? [] });

/** The shell a nested command string runs in (see newScope). */
const shellTool = (cmd) => (POSIX_SHELL.test(cmd) ? 'Bash' : /^(?:pwsh|powershell)$/i.test(cmd) ? 'PowerShell' : null);

/** A pipeline's unquoted parens, outside quotes, substitutions and blocks: how
 *  far it moves the subshell depth (`(` minus `)`). */
function parens(p) {
  let net = 0;
  let span;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '\\') i++;
    else if (ch === "'") {
      i = p.indexOf("'", i + 1);
      if (i === -1) break;
    } else if (ch === '"') {
      for (i++; i < p.length && p[i] !== '"'; i++) if (p[i] === '\\') i++;
    } else if ((span = substitutionAt(p, i, false) || blockAt(p, i))) i = span.end - 1;
    else if (ch === '(') net++;
    else if (ch === ')') net--;
  }
  return net;
}

/** Every command a line runs, as { cmd, words, text, dir, alts, tool, pipe, seg }:
 *  `cmd` is the command word's basename, `dir` the payload cwd walked through
 *  the cd/pushd/popd clauses before it, in text order (moveTo; UNKNOWN_DIR
 *  once a target can't be read), `alts` the other dirs a failed cd may have
 *  left it in (see newScope, #382), `tool` the shell running it (see newScope),
 *  `pipe` an identity shared by the commands of one pipeline and `seg` the
 *  command's place in it. Location clauses are consumed; a quoted command
 *  handed to a shell is expanded in place (eval/iex share this shell's
 *  location), and so is every substitution body (`…`, $(…), <(…)), which runs
 *  before the clause holding it, in a copy of the location. A block body
 *  (`{ … }`) is walked after its clause's own substitutions and shares the
 *  location, whether it runs once, many times or never. In bash a ( … )
 *  group's close, or the end of a stage of a pipeline of several, restores the
 *  dir before it (#171), and a backgrounded pipeline's cd moves only its job;
 *  PowerShell runs a group and a stage in place; with no tool, a close that
 *  moved the dir leaves it unknown. Other quoted text is an argument, never a
 *  command. Past MAX_NESTING it throws a NestingError, which the hook turns
 *  into a block. */
function commands(raw, scope) {
  // The top-level text is level 0: up to MAX_NESTING bodies below it are read.
  // The count is back to 0 after every outermost call, thrown or not.
  if (nesting > MAX_NESTING) throw new NestingError();
  nesting++;
  try {
    return walkCommands(raw, scope);
  } finally {
    nesting--;
  }
}

/** One level of commands(): the walk itself. */
function walkCommands(raw, scope) {
  const out = [];
  const caseDepths = []; // per open case block, the subshell depth inside it
  // Where the shell was before each open bash subshell (a ( … ) group, or a
  // stage of a pipeline of several), innermost last: its close restores it.
  const subshells = [];
  const where = () => ({ dir: scope.dir, alts: scope.alts, stay: scope.stay, stayCond: scope.stayCond });
  let closing = 0; // subshells the last clause closed
  const closeSubshells = () => {
    let outer;
    for (; closing > 0 && subshells.length; closing--) outer = subshells.pop();
    closing = 0;
    if (outer === undefined) return;
    if (scope.tool === 'Bash') Object.assign(scope, outer);
    else if (scope.dir !== outer.dir) scope.dir = UNKNOWN_DIR;
  };
  const pipeSeps = [];
  for (const [pi, p] of pipelines(raw, pipeSeps).entries()) {
    // A separator other than `&&` after a failed cd's chain runs the next
    // pipeline whether the cd worked or not: the shell may be in either dir.
    // A `||` branch that ends the shell (`|| exit 1`, `|| { …; exit; }`) ends
    // the failed cd's world instead. When the cd is an if/elif/while
    // condition, its body runs only if the cd worked: both dirs meet again at
    // the else, elif, fi or done.
    if (pi > 0 && scope.stay && pipeSeps[pi] !== '&&') {
      const text = p.trim();
      if (pipeSeps[pi] === '||' && ENDS_SHELL.test(text)) scope.stay = null;
      else if (!scope.stayCond || /^(?:else|elif|fi|done)\b/.test(text)) {
        scope.alts = otherDirs(scope.dir, [...scope.alts, ...scope.stay]);
        scope.stay = null;
      }
    }
    // A backgrounded pipeline (`cd x &`) runs as a job: its cd moves only the job.
    const job = pipeSeps[pi + 1] === '&';
    const before = where();
    const pipe = {};
    const start = out.length;
    const blocks = [];
    const segs = clauses(p, false, null, blocks);
    for (const [seg, c] of segs.entries()) {
      closeSubshells();
      const w = callWords(c, scope.tool);
      // A case arm's pattern (`a)`, `(a)`, `a|b)`) heads the command it runs, on
      // the `case … in` line or its own. On its own line it is told from a
      // group's `)` by depth: no subshell may have opened since the case began.
      let pattern = caseDepths.length && subshells.length === caseDepths[caseDepths.length - 1] && CASE_PATTERN.test(w[0] ?? '') ? w.shift() : null;
      // A lone `(` after if/while/until is a PowerShell condition when a `{`
      // body follows it or the `(` runs on past this clause (`for ($i=0; …`); a
      // bash subshell condition (`while (true); do`) closes with no `{`.
      const psBlock = () => /^\((?!\()/.test(w[0] ?? '') && (/\)\s*\{/.test(c) || !c.includes(')'));
      const wrappers = [];
      // The dir the call runs in: an env -C / --chdir moves it, not the scope (#427).
      let callDir = scope.dir;
      let callAlts = scope.alts;
      let opens = 0; // ( … ) subshells opened at command position
      // A `(` after if/while/until opens a PowerShell condition, not a subshell.
      const countOpens = (lead) => {
        if (!(/^(?:if|while|until)$/i.test(wrappers[wrappers.length - 1] ?? '') && psBlock())) opens += lead.split('(').length - 1;
      };
      for (;;) {
        if (w.length && /^[({!]+./.test(w[0])) {
          const lead = w[0].match(/^[({!]+/)[0];
          countOpens(lead);
          w[0] = w[0].slice(lead.length);
        }
        if (!w.length) break;
        // A prefix command (`timeout 5`, `env -u X`, `command -p`) runs the call after it.
        const moved = {};
        const run = !WRAPPER.test(w[0]) && prefixRead(w, scope.tool, moved);
        if (run) {
          if (moved.chdir !== undefined) {
            callDir = toDir(callDir, moved.chdir);
            callAlts = callAlts.map((d) => toDir(d, moved.chdir));
          }
          wrappers.push(w[0]);
          w.splice(0, w.length, ...run);
          continue;
        }
        if (!WRAPPER.test(w[0])) break;
        if (/^[({!]+$/.test(w[0])) countOpens(w[0]);
        wrappers.push(w.shift());
      }
      const opensCase = w[0] === 'case' && w[2] === 'in';
      if (opensCase) {
        w.splice(0, 3);
        if (CASE_PATTERN.test(w[0] ?? '')) pattern = w.shift();
      }
      // A `|` in a pattern splits no pipeline stage.
      if (segs.length > 1 && !opens && pattern === null) opens = 1; // a bash stage is a subshell of its own
      if (scope.tool === 'PowerShell') opens = 0;
      for (let i = 0; i < opens; i++) subshells.push(where());
      if (opensCase) caseDepths.push(subshells.length);
      // A pattern's parens open or close no subshell.
      closing = opens - parens(c) + (pattern === null ? 0 : parens(pattern));
      // A group's closing `)` sticks to its last word (`(git push)`), unless the
      // word opens a `(` of its own for it to close.
      if (w.length) {
        const last = w[w.length - 1];
        const extra = (last.match(/\)/g) || []).length - (last.match(/\(/g) || []).length;
        if (extra > 0) w[w.length - 1] = last.replace(/\)+$/, (m) => m.slice(extra));
        if (!w[w.length - 1]) w.pop();
      }
      // A clause opening with a condition block (`if (git push) { … }`) runs
      // that condition: the block loop below reads it, and every later
      // condition head of the clause (`} elseif (…) {`), as commands.
      const conditions = (blocks[seg] || []).filter(({ head }) => CONDITION_HEAD.test(head.trim()));
      if (conditions.length && conditions[0] === blocks[seg][0]) w.length = 0;
      const cmd = w.length ? commandName(w[0]) : '';
      const shellRun = shellLine(cmd, w); // the line this call runs as a shell
      // What runs as this pipeline stage: a body or shell line here is inside it (inStage).
      const stage = { pipe, seg };
      // A shell's own command string is parsed whole below; reading its
      // substitutions here too would count each gated verb twice.
      // A condition's own substitutions are read with it, below.
      const own = conditions.reduce((t, { head }) => t.replace(head.trim(), ''), c);
      if (!shellRun) for (const body of substitutions(own)) out.push(...commands(body, scopeCopy(scope)));
      for (const { head, body } of blocks[seg] || []) {
        const h = head.trim();
        // echo prints a `{ … }` it owns (bash: words, PowerShell: a script block)
        // unless bash would split it: a separator, redirect or substitution in it
        // runs. It owns one only when the clause is the echo: a later block's head
        // is just the text since the last `}` (`& { … } echo {`). One in a
        // condition, a call or a method argument (`if (echo x) {`, `echo (icm {`,
        // `.ForEach({`) is no echo arg.
        if (PRINTED.test(cmd) && PRINTED.test(h) && !/[;&|\n<>$`()]/.test(body)) continue;
        // The condition runs first, in place.
        const condition = CONDITION_HEAD.exec(h);
        if (condition) out.push(...inStage(commands(condition[2], scope), stage));
        out.push(...inStage(commands(body, scope), stage));
      }
      if (w.length && /^esac\)*$/.test(cmd)) caseDepths.pop();
      if (!w.length) continue;
      // A for/select word list and a `done` run nothing (bash `select W in …`;
      // PowerShell's select is Select-Object).
      if (/^for$/i.test(cmd) || (cmd === 'select' && w[2] === 'in') || /^done\)*$/.test(cmd)) continue;
      if (LOCATION.test(cmd)) {
        // A literal target that is no dir (a typo): the cd fails and the shell
        // stays where it was, for whatever runs past the `&&` chain it heads (#382).
        const stays = [];
        const land = (d) => {
          const to = moveTo(d, cmd, w.slice(1));
          if (typeof to === 'string' && !enterable(to, scope.made)) stays.push(d);
          return to;
        };
        const dir = land(scope.dir);
        scope.alts = otherDirs(dir, scope.alts.map(land));
        scope.dir = dir;
        if (stays.length) {
          scope.stay = [...(scope.stay ?? []), ...stays];
          scope.stayCond = /^(?:if|elif|while)$/i.test(wrappers[wrappers.length - 1] ?? '');
        }
        continue;
      }
      // eval/iex run in this shell: they share its location.
      if (EVAL.test(cmd)) {
        if (shellRun) out.push(...inStage(commands(shellRun.join(' '), scope), stage));
        continue;
      }
      if (shellTool(cmd)) {
        if (shellRun) out.push(...inStage(commands(shellRun.join(' '), newScope(callDir, shellTool(cmd), { alts: callAlts, made: scope.made })), stage));
        continue;
      }
      for (const made of madeBy(cmd, w, callDir)) if (typeof made === 'string') scope.made.push(made);
      out.push({ cmd, words: w, text: c, dir: callDir, alts: otherDirs(callDir, callAlts), tool: scope.tool, pipe, seg });
    }
    // Every call this pipeline ran, nested ones too: an outer walk overwrites
    // this, so `top` ends as the outermost pipeline the call runs in.
    for (const o of out.slice(start)) o.top = pipe;
    if (job) {
      closeSubshells();
      Object.assign(scope, before);
    }
  }
  closeSubshells();
  return out;
}


const PKG_RUNNER = /^(?:pnpm|npm|yarn|bun|npx|pnpx|bunx)(?:\.cmd)?$/i;
const PKG_FLAG_WITH_ARG = /^(?:--filter|-F|-C|--dir|--prefix|--workspace|-w)$/;
const PKG_GATE = /^(?:test|lint|typecheck|e2e|vitest|tsc)$/;
const JUST_GATE = /^(?:check|test|lint|typecheck|e2e|clippy)$/;
const firstArg = (args) => args.find((a) => !a.startsWith('-') && !a.startsWith('+'));

/** 3. Is this command a QA gate whose exit code matters? Read by command word
 *  and subcommand, so `npm view vitest` or `grep tsc` is not a gate (#98). */
function isGate({ cmd, words: w }) {
  const c = cmd.replace(/\.cmd$/i, '').toLowerCase();
  const args = w.slice(1);
  if (PKG_RUNNER.test(cmd)) {
    // Skip flags (and their values) and the run/exec verbs to the script or bin.
    let i = 0;
    for (; i < args.length; i++) {
      if (PKG_FLAG_WITH_ARG.test(args[i])) i++;
      else if (!args[i].startsWith('-') && !/^(?:run|exec|dlx|x)$/.test(args[i])) break;
    }
    const bin = args[i];
    if (bin === 'playwright' || bin === '@playwright/test') return firstArg(args.slice(i + 1)) === 'test';
    return PKG_GATE.test(bin || '');
  }
  if (c === 'vitest' || c === 'tsc') return true;
  if (c === 'playwright') return firstArg(args) === 'test';
  if (c === 'node') return args.includes('--test');
  if (c === 'just') return JUST_GATE.test(firstArg(args) || '');
  if (c === 'cargo') {
    const sub = firstArg(args);
    return sub === 'test' || sub === 'clippy' || sub === 'nextest' || (sub === 'fmt' && args.includes('--check'));
  }
  return false;
}

/** Every git call in a command, each with its subcommand, args, and the repo it
 *  runs in: the command's dir, then any `-C` on the call (an absolute one
 *  resolves an unknown dir; a relative one keeps it unknown), plus `alts`, the
 *  repos it runs in if a cd before it failed (#382). A null repo means
 *  no info and UNKNOWN_DIR a cd the guard couldn't read: rule 1 counts both
 *  as shared, rule 6 fails open. `tool` is the shell (newScope). */
export function gitCalls(raw, cwd, tool = null) {
  const out = [];
  for (const { cmd, words: w, dir, alts } of commands(raw, newScope(cwd, tool))) {
    if (/^git$/i.test(cmd)) out.push(gitCall(w, dir, alts));
    else if (/^xargs$/i.test(cmd)) {
      // #327: through xargs, only the two git calls rules 1, 2 and 6 judge are read
      // (marked xargs: their paths come from stdin); every other payload stays
      // unread, as #291 left the runner readers.
      const run = xargsRun(w);
      const g = run && /^git$/i.test(commandName(run[0])) ? gitCall(run, dir, alts) : null;
      if (g && XARGS_GIT.has(g.sub)) out.push({ ...g, xargs: true });
    }
  }
  return out;
}

/** A git call's subcommand, args and repo, from its words (`git` first), and
 *  `alts`, the other repos it may run in after a failed cd (#382). */
function gitCall(w, dir, alts = []) {
  let repo = dir;
  let i = 1;
  for (; i < w.length && w[i].startsWith('-'); i++) {
    if (w[i] === '-C' && w[i + 1] !== undefined) {
      const to = w[++i];
      repo = toDir(repo, to);
      alts = alts.map((d) => toDir(d, to));
    } else if (GIT_OPT_WITH_ARG.test(w[i])) i++;
  }
  return { sub: w[i] || null, args: w.slice(i + 1), repo, alts: otherDirs(repo, alts) };
}

const XARGS_GIT = new Set(['add', 'checkout-index']);
// GNU xargs: short options taking a value (attached `-n1` or the next word),
// short ones whose optional value only attaches (`-i{}`, `-l1`, `-eEOF`), and
// long ones taking a value (`--max-args=1` or `--max-args 1`).
const XARGS_SHORT_VALUE = 'adEILnPs';
const XARGS_SHORT_ATTACHED = 'eil';
const XARGS_LONG_VALUE = /^--(?:arg-file|delimiter|max-args|max-procs|max-chars|process-slot-var)$/;

/** The words of the command an `xargs` call runs (from its command word on),
 *  read past xargs's own options, or null when it names none. */
function xargsRun(w) {
  let i = 1;
  for (; i < w.length && w[i].startsWith('-') && w[i] !== '-'; i++) {
    const a = w[i];
    if (a === '--') {
      i++;
      break;
    }
    if (a.startsWith('--')) {
      if (XARGS_LONG_VALUE.test(a)) i++;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      if (XARGS_SHORT_ATTACHED.includes(a[j])) break;
      if (XARGS_SHORT_VALUE.includes(a[j])) {
        if (j === a.length - 1) i++;
        break;
      }
    }
  }
  return i < w.length ? w.slice(i) : null;
}

/** Every `gh` call's subcommand pair (`gh pr create` → sub 'pr', action
 *  'create') and its args, parsed by command word the same way as a git call
 *  — never by substring, so quoted text and commit messages never trigger it. */
export function ghCalls(raw, cwd, tool = null) {
  const out = [];
  for (const { cmd, words: w } of commands(raw, newScope(cwd, tool))) {
    if (!/^gh$/i.test(cmd)) continue;
    // `-R x` / `--repo x` take a value, before the subcommand or after it.
    const nonFlag = w.slice(1).filter((a, i, all) => !a.startsWith('-') && !/^(?:-R|--repo)$/.test(all[i - 1]));
    out.push({ sub: nonFlag[0] || null, action: nonFlag[1] || null, args: w.slice(1) });
  }
  return out;
}

const PUSH_VALUE_FLAGS = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);
const PUSH_REF_RIDERS = new Set(['--tags', '--follow-tags', '--all', '--branches', '--mirror', '--prune']);

/** A push whose args delete remote branches only — `--delete`/`-d`, or every
 *  refspec of the form `:branch` (after the remote). A ref-writing rider
 *  (`--tags`, `--all`, ...) makes it a real push; a flag's value (`-o -d`) is
 *  not the delete flag. */
function isBranchDelete(args) {
  const own = args.filter((a, i) => !PUSH_VALUE_FLAGS.has(args[i - 1]));
  if (own.some((a) => PUSH_REF_RIDERS.has(a))) return false;
  if (own.some((a) => a === '--delete' || a === '-d')) return true;
  const refspecs = own.filter((a) => !a.startsWith('-')).slice(1);
  return refspecs.length > 0 && refspecs.every((r) => /^:[^:]/.test(r));
}

/** 8. Every verb a command would spend a push/PR approval on, in order —
 *  empty when nothing here is gated. `git push --dry-run` and remote branch
 *  deletes are exempt. */
export function gatedVerbs(raw, cwd, tool = null) {
  const cmd = scrub(raw);
  const out = [];
  for (const { sub, args } of gitCalls(cmd, cwd, tool)) {
    if (sub === 'push' && !args.includes('--dry-run') && !isBranchDelete(args)) out.push('git push');
  }
  for (const { sub, action } of ghCalls(cmd, cwd, tool)) {
    if (sub === 'pr' && (action === 'create' || action === 'merge')) out.push(`gh pr ${action}`);
  }
  return out;
}

/** The first gated verb, or null — callers must check this FIRST and read
 *  nothing else when it's null, so a non-gated command costs zero extra I/O. */
export function gatedVerb(raw, cwd, tool = null) {
  return gatedVerbs(raw, cwd, tool)[0] || null;
}

// ---- 8. the canonical ship command (#305) -----------------------------------
// An approval binds to a branch only through a command the guard can read
// whole: one push, PR create or merge, optionally after a cd to a literal
// path and before a redirect and a tail/head. Any earlier step in the same
// command could change what ships after the guard read it, so this grammar has
// room for none. It has its own small tokenizer on the raw text: none of the
// big parser's allowances apply.

// A plain unquoted word character (`~` leads a path; `\` is one in PowerShell only).
const SHIP_CHAR = /[A-Za-z0-9_./:@%+=-]/;
// Ends an unquoted word.
const SHIP_STOP = /[ \t;&|<>(){}\n\r]/;
// The one shell expansion allowed (bash): a quoted heredoc fed to cat, as
// Claude Code writes a PR body: "$(cat <<'EOF' … EOF\n)".
const HEREDOC_SUB = /^\$\(cat <<(['"])([\w.-]+)\1\n/;
// Marks a heredoc body in a word: data, never a name, path or ref.
const OPAQUE = '\0';
const PUSH_FLAG = /^(?:-u|--set-upstream|-q|--quiet|-v|--verbose|-f|--force|--force-with-lease(?:=.*)?|--force-if-includes|--progress|--no-progress|--porcelain)$/s;
const REMOTE_NAME = /^[A-Za-z0-9][\w.-]*$/;
// A branch name the guard can read: no `..`, `//`, leading `-`/`+`/`@`, or trailing `/` or `.`.
const BRANCH = /^(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9_][\w./-]*(?<![./])$/;
const PR_URL = /^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;
const GH_REPO_ARG = /^(?:[\w.-]+\/)?[\w.-]+\/[\w.-]+$/;
const CREATE_VALUE = new Set(['-t', '--title', '-b', '--body', '-F', '--body-file', '-B', '--base', '-H', '--head', '-R', '--repo', '-l', '--label', '-a', '--assignee', '-r', '--reviewer', '-m', '--milestone', '-p', '--project', '-T', '--template']);
const CREATE_BOOL = new Set(['-d', '--draft', '-f', '--fill', '--fill-first', '--fill-verbose', '--no-maintainer-edit', '-w', '--web']);
const MERGE_VALUE = new Set(['-R', '--repo', '-t', '--subject', '-b', '--body', '-F', '--body-file', '--match-head-commit', '-A', '--author-email']);
const MERGE_BOOL = new Set(['-r', '--rebase', '-s', '--squash', '-m', '--merge', '-d', '--delete-branch', '--delete-branch=true', '--delete-branch=false', '--auto', '--disable-auto', '--admin']);
// The long name a short gh flag the guard reads stands for.
const GH_LONG = { '-R': '--repo', '-H': '--head', '-F': '--body-file' };
const TRUE_CFG = /^(?:true|yes|on|1)$/i;

/** The HEREDOC_SUB word whose `"` is `text[i]`, closed at the first line that
 *  is the delimiter, followed by `)"`: `{ body, end }` (`end` just past the
 *  closing `"`; `body` the heredoc's text, as the substitution passes it, its
 *  trailing newlines cut), `{ why }` when it doesn't close so, or null when
 *  none opens there. */
function heredocSub(text, i) {
  const sub = HEREDOC_SUB.exec(text.slice(i + 1));
  if (!sub) return null;
  const delim = sub[2];
  const start = i + 1 + sub[0].length;
  const body = (pos) => text.slice(start, pos).replace(/\n+$/, '');
  for (let pos = start; ; ) {
    const nl = text.indexOf('\n', pos);
    const end = nl < 0 ? text.length : nl;
    const line = text.slice(pos, end);
    if (line === delim) {
      if (!text.startsWith(')"', end + 1)) return { why: 'its heredoc body is followed by more than `)"`' };
      return { body: body(pos), end: end + 3 };
    }
    if (line.startsWith(`${delim})"`)) return { body: body(pos), end: pos + delim.length + 2 };
    if (nl < 0) return { why: 'its heredoc is never closed' };
    pos = nl + 1;
  }
}

/** The command as tokens — `{ word, tilde }`, `{ op, at, end }` (`&&`, `;`,
 *  `|`, at its index in the trimmed text) or `{ redirect }` — or `{ why,
 *  tokens }` at the first thing outside the grammar, with the tokens before it.
 *  `tilde` marks a word led by an unquoted `~` (home). `ps`: PowerShell's
 *  quoting rules. */
function shipTokens(raw, ps) {
  const text = raw.replace(/\s+$/, '');
  const tokens = [];
  const fail = (why) => ({ why, tokens });
  if (ps && /[\u2018-\u201f]/.test(text)) return fail('it holds a Unicode quote, which PowerShell reads as a quote');
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t') {
      i++;
      continue;
    }
    if (text.startsWith('&&', i) || c === ';' || (c === '|' && text[i + 1] !== '|')) {
      const op = c === '&' ? '&&' : c;
      tokens.push({ op, at: i, end: i + op.length });
      i += op.length;
      continue;
    }
    const redirect = /^(?:2>&1|2?>\/dev\/null)(?=[ \t]|$)/.exec(text.slice(i));
    if (redirect) {
      tokens.push({ redirect: redirect[0] });
      i += redirect[0].length;
      continue;
    }
    if (SHIP_STOP.test(c)) return fail(`it holds ${c === '\n' || c === '\r' ? 'a newline' : `"${c}"`} outside quotes`);
    const start = i;
    let word = '';
    while (i < text.length && !SHIP_STOP.test(text[i])) {
      const ch = text[i];
      if (ch === "'") {
        // bash: literal to the next quote; PowerShell: '' is a quote inside.
        let j = i + 1;
        for (;;) {
          const k = text.indexOf("'", j);
          if (k < 0) return fail('it has an unclosed quote');
          word += text.slice(j, k);
          if (ps && text[k + 1] === "'") {
            word += "'";
            j = k + 2;
            continue;
          }
          i = k + 1;
          break;
        }
      } else if (ch === '"') {
        const sub = !ps && heredocSub(text, i);
        if (sub) {
          if (sub.why) return fail(sub.why);
          i = sub.end;
          word += OPAQUE;
          continue;
        }
        // No expansion inside: bash escapes \" \\ and a line continuation,
        // PowerShell doubles a quote ("").
        let j = i + 1;
        for (;;) {
          const q = text[j];
          if (q === undefined) return fail('it has an unclosed quote');
          if (q === '$' || q === '`') return fail(`it holds ${q} inside double quotes`);
          if (q === '"' && !(ps && text[j + 1] === '"')) break;
          if (q === '"' || (!ps && q === '\\' && /["\\\n]/.test(text[j + 1] ?? ''))) {
            if (text[j + 1] !== '\n') word += text[j + 1];
            j += 2;
          } else {
            word += q;
            j++;
          }
        }
        i = j + 1;
      } else if (SHIP_CHAR.test(ch) || (ps && ch === '\\') || (ch === '~' && i === start && /^(?:[/ \t;&|]|$)/.test(text[i + 1] ?? ''))) {
        if (ps && ch === '@' && i === start) return fail('it holds a PowerShell splat (@)');
        word += ch;
        i++;
      } else {
        return fail(`it holds "${ch}" outside quotes`);
      }
    }
    if (ps && word === '--%') return fail("it holds PowerShell's --% stop-parsing token");
    // PowerShell 5.1 drops an empty argument to a native command and re-splits
    // one holding a quote, or a backslash with a space: git or gh would read
    // other args than these.
    if (ps && (word === '' || word.includes('"') || (/\s/.test(word) && word.includes('\\')))) {
      return fail('it holds an empty or quote-bearing argument, which PowerShell 5.1 passes to git or gh re-split');
    }
    tokens.push({ word, tilde: text[start] === '~' });
  }
  return { tokens };
}

/** The existing dir a cd (`cd`: absolute only) or `git -C` word names from
 *  `base`, or null. On Windows an absolute path must carry its drive (Git
 *  Bash's `/c/…` is `C:/…`): a bare `/x` means different dirs to Git Bash, to
 *  PowerShell and to this process. PowerShell passes a `-C ~` to git as is. */
function shipDir(base, { word, tilde }, ps, cd) {
  if (word.includes(OPAQUE) || (tilde && ps && !cd)) return null;
  const drive = (s) => (process.platform === 'win32' ? s.replace(/^\/([a-zA-Z])(?:\/|$)/, (_, d) => `${d.toUpperCase()}:/`) : s);
  // Bash's ~ is $HOME; this process's is homedir() (USERPROFILE on Windows).
  if (tilde && !ps && process.env.HOME && resolve(drive(process.env.HOME)).toLowerCase() !== resolve(homedir()).toLowerCase()) return null;
  let p = tilde ? expandHome(word) : word;
  if (process.platform === 'win32') {
    if (!ps) p = drive(p);
    if (/^[a-zA-Z]:(?![\\/])/.test(p) || (isAbsolute(p) && !/^[a-zA-Z]:[\\/]/.test(p))) return null;
  }
  if (cd && !isAbsolute(p)) return null;
  const dir = resolve(base ?? '', p);
  try {
    return statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

/** A remote URL, a gh `-R` value or a PR URL as one comparable `host/owner/repo`
 *  string: scheme, credentials, port, `.git` and a `/pull/N` tail dropped,
 *  lowercased; a bare `owner/repo` is on github.com. */
function repoSlug(ref) {
  let s = String(ref).trim().replace(/^[a-z][\w+.-]*:\/\//i, '').replace(/^[^@/]+@/, '');
  s = s.replace(/^([^/:]+):(?!\d+\/)/, '$1/').replace(/^([^/]+):\d+\//, '$1/');
  s = s.replace(/\/pull\/\d+.*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
  return s.split('/').length === 2 ? `github.com/${s}` : s;
}

/** A repo's remote, branch, push and url config in one read, as git sees it:
 *  key → every value, in order (git's single-valued keys take the last).
 *  Section and variable names come lowercased; subsections keep their case.
 *  Empty when no key matches (git's exit 1, nothing printed); null when the
 *  read failed (timeout, spawn error, any other exit) — callers fail closed. */
export function gitConfig(repo) {
  const r = spawnSync('git', ['-C', repo, 'config', '--get-regexp', '^(remote|branch|push|url)\\.'], { encoding: 'utf8', timeout: 4000 });
  const noMatch = r.status === 1 && !r.stdout && !(r.stderr || '').trim();
  if (r.error || (r.status !== 0 && !noMatch)) return null;
  const cfg = new Map();
  for (const line of (r.stdout || '').split('\n')) {
    const sp = line.indexOf(' ');
    const key = sp > 0 ? line.slice(0, sp) : line.trim();
    if (key) cfg.set(key, [...(cfg.get(key) || []), sp > 0 ? line.slice(sp + 1).trim() : 'true']);
  }
  return cfg;
}

/** The value git uses for a single-valued key: the last one set. */
const last = (cfg, key) => cfg.get(key)?.at(-1);

/** The branch checked out in `dir`, or null (no dir, not a repo, detached HEAD). */
const liveBranch = (dir) => (dir ? currentBranch(dir) || null : null);

/** The `host/owner/repo` gh would act on from `repo`: a remote `gh repo
 *  set-default` resolved, else upstream, github, origin, then the first. */
function ghRemoteSlug(repo) {
  const cfg = gitConfig(repo);
  if (!cfg) return null;
  const names = [...cfg.keys()].map((k) => /^remote\.(.+)\.url$/.exec(k)?.[1]).filter(Boolean);
  const name = names.find((n) => cfg.has(`remote.${n}.gh-resolved`)) || ['upstream', 'github', 'origin'].find((n) => names.includes(n)) || names[0];
  return name ? repoSlug(last(cfg, `remote.${name}.url`)) : null;
}

/** Why push config could send `git push <remote> <branch>` somewhere other
 *  than `url` and that branch, or null. */
function pushConfigRisk(cfg, remoteName, url, branch) {
  const r = `remote.${remoteName}`;
  // A remote from a legacy .git/remotes or .git/branches file, which this read can't see.
  if (!cfg.has(`${r}.url`)) return `${r}.url is not in its config (a legacy remotes/branches file?)`;
  if (cfg.has(`${r}.push`)) return `${r}.push maps its refspecs`;
  // upstream/tracking send an explicit `<remote> <branch>` to the branch's
  // upstream; simple (git's default) and the rest keep its name.
  const mode = last(cfg, 'push.default');
  const merges = cfg.get(`branch.${branch}.merge`) || [];
  if (/^(?:upstream|tracking)$/i.test(mode ?? '') && merges.some((m) => m !== `refs/heads/${branch}`)) return `push.default=${mode} sends it to its upstream ${merges.join(', ')}`;
  if (TRUE_CFG.test(last(cfg, `${r}.mirror`) ?? '')) return `${r}.mirror is set`;
  if ((cfg.get(`${r}.pushurl`) || []).length > 1 || (!cfg.has(`${r}.pushurl`) && (cfg.get(`${r}.url`) || []).length > 1)) return `${r} pushes to more than one URL`;
  for (const [k, vs] of cfg) {
    if (/^url\..+\.(?:push)?insteadof$/.test(k) && vs.some((v) => url.startsWith(v))) return `${k} rewrites its URL`;
  }
  if (TRUE_CFG.test(last(cfg, 'push.followtags') ?? '')) return 'push.followTags pushes tags along';
  const subs = last(cfg, 'push.recursesubmodules');
  if (subs !== undefined && !/^(?:no|check|false)$/i.test(subs)) return `push.recurseSubmodules=${subs} pushes submodules along`;
  return null;
}

/** A default PR head lookup: `gh api repos/<owner>/<repo>/pulls/<n>`'s
 *  head.ref, in the repo the call acts on (REST, so a cloud session, which
 *  refuses `gh pr`, reads it too, #386). Null on any failure — the caller
 *  fails closed. */
function ghPrHead(ref, slug, read = ghApiRead) {
  const n = /(\d+)$/.exec(String(ref))?.[1];
  const [host, owner, repo] = String(slug).split('/');
  const head = n && repo ? read(host, `repos/${owner}/${repo}/pulls/${n}`)?.head?.ref : null;
  return typeof head === 'string' && head ? head : null;
}

/** `git [-C <path>] push [flags] <remote> <branch>`'s target from `base`. */
function pushShip(words, base, ps) {
  let repo = base;
  let i = 1;
  if (words[1]?.word === '-C' && words[2]) {
    repo = shipDir(base, words[2], ps, false);
    if (!repo) return { why: `git -C ${words[2].word} is not a dir that exists` };
    i = 3;
  }
  if (words[i]?.word !== 'push') return { why: 'its git call is not a plain `git [-C <path>] push`' };
  const pos = [];
  for (const { word: a } of words.slice(i + 1)) {
    if (!a.startsWith('-')) pos.push(a);
    else if (!PUSH_FLAG.test(a)) return { why: `push flag ${a} is not one the guard reads` };
  }
  if (pos.length !== 2) return { why: 'a push must name exactly `<remote> <branch>`' };
  const [remote, ref] = pos;
  if (!REMOTE_NAME.test(remote)) return { why: `"${remote}" is not a plain remote name` };
  if (!repo || currentBranch(repo) === null) return { why: 'its dir is not a git checkout' };
  const branch = ref === 'HEAD' ? liveBranch(repo) : ref.replace(/^refs\/heads\//, '');
  if (!branch) return { why: 'HEAD is detached there' };
  if (!BRANCH.test(branch) || branch.startsWith('refs/')) return { why: `"${ref}" is not a branch name the guard can read` };
  const r = spawnSync('git', ['-C', repo, 'remote', 'get-url', '--push', '--all', remote], { encoding: 'utf8', timeout: 4000 });
  const urls = r.status === 0 ? (r.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean) : [];
  if (urls.length !== 1) return { why: urls.length ? `remote "${remote}" pushes to more than one URL` : `"${remote}" is not a remote git can resolve there` };
  const cfg = gitConfig(repo);
  if (!cfg) return { why: 'its git config could not be read' };
  const configured = last(cfg, `remote.${remote}.pushurl`) || last(cfg, `remote.${remote}.url`) || urls[0];
  const risk = pushConfigRisk(cfg, remote, configured, branch) || pushConfigRisk(cfg, remote, urls[0], branch);
  if (risk) return { why: risk };
  return { verb: 'git push', target: `${repoSlug(urls[0])}#${branch}`, use: {}, dir: repo, branch };
}

/** gh pr args read against its value and boolean flags: `{ flags, pos }`
 *  (flag → its values, short names the guard reads under their long ones),
 *  or `{ why }` for an unknown flag. */
function ghArgs(args, value, bool) {
  const flags = new Map();
  const pos = [];
  const add = (k, v) => flags.set(GH_LONG[k] ?? k, [...(flags.get(GH_LONG[k] ?? k) || []), v]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) pos.push(a);
    else if (bool.has(a)) add(a, true);
    else {
      const eq = a.startsWith('--') ? a.indexOf('=') : -1;
      const name = eq > 0 ? a.slice(0, eq) : a;
      const v = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (!value.has(name)) return { why: `gh flag ${a} is not one the guard reads` };
      if (v === undefined) return { why: `gh flag ${a} has no value` };
      add(name, v);
    }
  }
  if ((flags.get('--repo') || []).length > 1 || (flags.get('--head') || []).length > 1) return { why: 'it names --repo or --head twice' };
  return { flags, pos };
}

/** The repo a gh pr call acts on: -R, else a PR URL, else `dir`'s gh remote. */
function ghRepo(flags, dir, url) {
  const flag = flags.get('--repo')?.[0];
  if (flag !== undefined && (flag.includes(OPAQUE) || !GH_REPO_ARG.test(flag))) return { why: `-R ${flag} is not OWNER/REPO` };
  const fromFlag = flag && repoSlug(flag);
  const fromUrl = url && repoSlug(url);
  if (fromFlag && fromUrl && fromFlag !== fromUrl) return { why: 'its -R and PR URL name different repos' };
  const slug = fromFlag || fromUrl || (dir && currentBranch(dir) !== null ? ghRemoteSlug(dir) : null);
  return slug ? { slug, owner: slug.split('/')[1] } : { why: 'the guard can read no repo for it (no -R, and its dir is not a checkout with a remote)' };
}

/** `gh pr create [flags]`'s target from `dir`. */
function createShip(args, dir) {
  const p = ghArgs(args, CREATE_VALUE, CREATE_BOOL);
  if (p.why) return p;
  if (p.pos.length) return { why: 'gh pr create takes no positional args' };
  if ((p.flags.get('--body-file') || []).includes('-')) return { why: '--body-file - reads stdin' };
  const repo = ghRepo(p.flags, dir, null);
  if (repo.why) return repo;
  const head = p.flags.get('--head')?.[0];
  const [, owner, named] = head === undefined ? [] : /^(?:([^:]*):)?(.*)$/s.exec(head);
  if (owner !== undefined && owner.toLowerCase() !== repo.owner) return { why: `its head ${head} is in another owner's fork` };
  const branch = head === undefined ? liveBranch(dir) : named;
  if (!branch || !BRANCH.test(branch)) return { why: head === undefined ? 'no branch is checked out in its dir' : `--head ${head} is not a branch name the guard can read` };
  return { verb: 'gh pr create', target: `${repo.slug}#${branch}`, use: { create: true }, dir, branch, slug: repo.slug };
}

/** `gh pr merge [<N>|#N|<branch>|<PR URL>] [flags]`'s target from `dir`. */
function mergeShip(args, dir, prHead) {
  const p = ghArgs(args, MERGE_VALUE, MERGE_BOOL);
  if (p.why) return p;
  if (p.pos.length > 1) return { why: 'gh pr merge takes one PR argument' };
  const auto = p.flags.has('--auto');
  const off = p.flags.has('--disable-auto');
  if (auto && off) return { why: 'it holds both --auto and --disable-auto' };
  const [arg] = p.pos;
  const isUrl = arg !== undefined && PR_URL.test(arg);
  const repo = ghRepo(p.flags, dir, isUrl ? arg : null);
  if (repo.why) return repo;
  let branch;
  if (arg === undefined) branch = p.flags.has('--repo') ? null : liveBranch(dir);
  else if (/^#?\d+$/.test(arg) || isUrl) branch = prHead(arg.replace(/^#/, ''), p.flags.get('--repo')?.[0] ?? null, dir, repo.slug);
  else branch = arg;
  if (!branch || !BRANCH.test(branch)) {
    return { why: arg === undefined ? 'it names no PR (with -R, or outside a checkout on a branch)' : /^#?\d+$/.test(arg) || isUrl ? `gh could not look up PR ${arg}'s head branch` : `"${arg}" is not a PR the guard can read` };
  }
  const pr = arg !== undefined && (/^#?\d+$/.test(arg) || isUrl) ? /(\d+)$/.exec(arg)[1] : null;
  return { verb: 'gh pr merge', target: `${repo.slug}#${branch}`, use: auto ? { auto: true } : off ? {} : { merge: true }, dir, branch, slug: repo.slug, pr };
}

/** 8. A canonical ship command's `{ verb, target: 'host/owner/repo#branch', use }`
 *  (use: this call's create / auto / merge), read live from the checkout,
 *  remotes and config; or `{ why }` when `raw` is anything else:
 *  `[cd <abs path> SEP] CALL [2>&1 | >/dev/null | 2>/dev/null]* [| tail|head -N]`,
 *  SEP `&&` in bash, `;` or `&&` in PowerShell, CALL a push, PR create or
 *  merge in the shapes hooks/README.md rule 8 lists.
 *  `deps.prHead(ref, repoFlag, dir, slug)` looks up a PR's head branch (`gh api`
 *  by default, through `deps.ghApi(host, path)` when given). */
export function canonicalShip(raw, cwd, tool = null, deps = {}) {
  const read = shipCalls(raw, cwd, tool, deps);
  if (read.why) return read;
  const ships = read.calls.map(({ verb, target, use }) => ({ verb, target, use }));
  return ships.length === 1 ? ships[0] : shipChain(ships);
}

/** A canonical ship command's calls, each `{ verb, target, use, dir, branch }`
 *  (a PR create or merge adds its `slug`, a merge its `pr` number when it names
 *  one), or `{ why }` — canonicalShip's reading, call by call. */
export function shipCalls(raw, cwd, tool = null, deps = {}) {
  const ps = tool === 'PowerShell';
  const lexed = shipTokens(String(raw ?? ''), ps);
  if (lexed.why) return lexed;
  const t = lexed.tokens;
  let base = typeof cwd === 'string' ? cwd : null;
  let k = 0;
  if (t[0]?.word === 'cd') {
    // Bash's `;` would run the call in the old dir if the cd failed; PowerShell
    // 5.1 has no `&&`.
    if (!t[1]?.word || !(t[2]?.op === '&&' || (ps && t[2]?.op === ';'))) return { why: 'a cd before the call must be `cd <absolute path> &&`' };
    // Set-Location reads [ ] * ? as wildcards, quoted or not, and its failure
    // doesn't stop the call.
    if (ps && /[[\]*?]/.test(t[1].word)) return { why: `PowerShell's cd reads the wildcard chars in ${t[1].word}` };
    base = shipDir(null, t[1], ps, true);
    if (!base) return { why: `cd ${t[1].word} is not an absolute path to a dir that exists` };
    k = 3;
  }
  // A chain of calls (#456): each one read live before any runs. A push or PR
  // create changes no checkout, remote or config a later call reads; a merge
  // can (`--delete-branch` checks out the default branch), so it comes last.
  const ships = [];
  for (;;) {
    const words = [];
    while (t[k]?.word !== undefined) words.push(t[k++]);
    while (t[k]?.redirect) k++;
    if (t[k]?.op === '|') {
      const [cmd, a, b] = [t[k + 1]?.word, t[k + 2]?.word, t[k + 3]?.word];
      if (!/^(?:tail|head)$/.test(cmd ?? '')) return { why: 'its pipe goes to something other than tail or head' };
      if (/^-\d+$/.test(a ?? '')) k += 3;
      else if (a === '-n' && /^\d+$/.test(b ?? '')) k += 4;
      else return { why: 'its tail/head takes something other than -N or -n N' };
    }
    const ship = shipCall(words, base, ps, deps);
    if (ship.why) return ship;
    ships.push(ship);
    if (k >= t.length) break;
    if (!(t[k].op === '&&' || (ps && t[k].op === ';'))) return { why: `it carries another step (${t[k].op ? `\`${t[k].op}\`` : 'a redirect or word out of place'})` };
    if (++k >= t.length) return { why: `it has no call after its last \`${t[k - 1].op}\`` };
  }
  return { calls: ships };
}

/** One call of a canonical ship command, from its words and dir. */
function shipCall(words, base, ps, deps) {
  const w = words.map((x) => x.word);
  const env = Object.keys(process.env);
  const gitEnv = env.find((e) => /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|NAMESPACE|CONFIG.*)$/i.test(e));
  if (gitEnv) return { why: `the hook's env sets ${gitEnv}` };
  if (w[0] === 'git') return pushShip(words, base, ps);
  if (w[0] === 'gh' && w[1] === 'pr' && (w[2] === 'create' || w[2] === 'merge')) {
    const ghEnv = env.find((e) => /^GH_(?:REPO|HOST)$/i.test(e));
    if (ghEnv) return { why: `the hook's env sets ${ghEnv}` };
    return w[2] === 'create' ? createShip(w.slice(3), base) : mergeShip(w.slice(3), base, deps.prHead ?? ((ref, _flag, _dir, slug) => ghPrHead(ref, slug, deps.ghApi)));
  }
  return { why: 'its call is not `git push`, `gh pr create` or `gh pr merge`' };
}

/** A chain's `{ verb, verbs, target, use, last }` (`use` its calls' uses merged,
 *  `last` its last call's), or `{ why }`: every call ships one target, a create
 *  and a merge at most once, a merge last. */
function shipChain(ships) {
  const verbs = ships.map((s) => s.verb);
  const targets = [...new Set(ships.map((s) => s.target))];
  if (targets.length > 1) return { why: `its calls ship more than one target (${targets.join(', ')})` };
  for (const v of ['gh pr create', 'gh pr merge']) {
    if (verbs.filter((x) => x === v).length > 1) return { why: `it holds more than one ${v}` };
  }
  if (verbs.indexOf('gh pr merge') >= 0 && verbs.indexOf('gh pr merge') !== verbs.length - 1) return { why: 'a merge must be its last call' };
  return { verb: verbs.join(' && '), verbs, target: targets[0], use: Object.assign({}, ...ships.map((s) => s.use)), last: ships.at(-1).use };
}

const APPROVE_RE = /\b(commit|push|pr|pull request|merge|ship|land)\b/i;

/** Does some answer value read as approving (mentions the act) without also
 *  reading as a refusal? Only the record's own answers are considered — the
 *  caller already picked the single most recent record. */
export function isApproving(answers) {
  return Object.values(answers).some((v) => APPROVE_RE.test(v) && !denies(v, APPROVE_RE));
}

// Claude Code's own "user" prompt sources (its binary maps exactly these three
// to "user"): typed at the prompt, queued while busy, or a suggestion the user
// accepted. `sdk` (claude -p, Desktop), `system` (peer and teammate messages,
// task notifications, scheduled wakeups) and no source at all (tool results,
// hook feedback, reminders, command output, compact summaries) are not.
const USER_PROMPT_SOURCES = new Set(['typed', 'queued', 'suggestion_accepted']);

/** Is transcript record `o` a prompt entered at a session's prompt? */
export function isUserPrompt(o) {
  return (
    o?.type === 'user' &&
    !o.isMeta &&
    !o.isSidechain &&
    !o.isCompactSummary &&
    o.toolUseResult === undefined &&
    o.origin?.kind === 'human' &&
    USER_PROMPT_SOURCES.has(o.promptSource)
  );
}

/** Could user prompt `o` be a launch argument? A model can launch a session
 *  itself, and its argument records as typed + human: `claude --bg` stamps
 *  every record with `sessionKind`, and a positional prompt is its process's
 *  first (`turnPosition.promptIndex` 1; latestApproval also checks for an
 *  assistant turn before it, for records that predate turnPosition). Such a
 *  prompt can't approve, but it still refuses or holds an older approval —
 *  "stop" as the first prompt after --resume must count. */
function launchShaped(o) {
  return o.sessionKind !== undefined || o.turnPosition?.promptIndex === 1;
}

// Text inside a typed prompt that the user didn't write: pasted blocks and
// appended reminders (an unclosed one runs to the end).
const NOT_TYPED_RE = /<(pasted_content|system-reminder)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;

/** The text of user prompt record `o` with pasted blocks and reminders cut,
 *  or null when its content is unreadable. */
export function typedPromptText(o) {
  const c = o?.message?.content;
  const text =
    typeof c === 'string'
      ? c
      : Array.isArray(c)
        ? c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
        : null;
  return text === null ? null : text.replace(NOT_TYPED_RE, ' ');
}

// A typed prompt is prose, not a picked option. Replaying real prompts, the
// answer wording alone approved task briefs and asides ("its when the pr is
// linked…", "keep commit."), and review probes got nouns, conditions and
// retractions through ("PR #183 failed CI", "push it once I review", "Push —
// actually no"). So a typed approval is ship words only, with a ship act.
const SHIP_ACT_RE = /^(?:push|pr|merge|ship|land)$/i;
const SHIP_WORDS = new Set(
  'push pr merge ship land pull request commit open create raise rebase it them this that the a an all both branch changes again too also and then now please go ahead lgtm sgtm ok okay yes yep yeah sure great good looks fine perfect nice cool alright approved thanks ty'.split(' '),
);
// Typed words that take back an older approval (on top of the answer check's `denies`).
const TYPED_REFUSE_RE = /\b(?:stop|cancel|abort|nope|nah|later|actually|hang on)\b/i;

/** Does typed prompt text approve? Printable ASCII only (a word the check
 *  can't read, "нет" or 🚫, or a full-width "？" must not slip past), every
 *  word a ship word, at least one a ship act, and no question mark: "lgtm
 *  push and pr", "ok, merge it", "land it". */
export function isPromptApproving(text) {
  const words = (text.match(/[\w'’]+/g) || []).map((w) => w.toLowerCase());
  return (
    /^[\t\n\r\x20-\x7e]*$/.test(text) &&
    !text.includes('?') &&
    words.length > 0 &&
    words.every((w) => SHIP_WORDS.has(w)) &&
    (words.some((w) => SHIP_ACT_RE.test(w)) || /\bpull request\b/i.test(text))
  );
}

/** Does any line before index `end` hold an assistant record? */
function assistantBefore(lines, end) {
  for (let i = 0; i < end; i++) {
    if (!lines[i].includes('"assistant"')) continue;
    try {
      if (JSON.parse(lines[i])?.type === 'assistant') return true;
    } catch {
      // torn line
    }
  }
  return false;
}

/** The approving user record's `{ uuid, cwd, approves, answers }` (its `cwd`
 *  field, the approving predicate's value, and an answer record's answers —
 *  null for a typed prompt), or null. Candidates are the latest
 *  AskUserQuestion answer and the latest typed prompt, newest first: the first
 *  that approves wins. An answer that doesn't approve blocks, as before #180; a
 *  typed prompt that refuses or can't be read blocks; a neutral typed prompt
 *  ("also fix the typo") defers to the older candidate. An approving record
 *  without a uuid can't be spent, so it blocks. Throws on an unreadable file —
 *  the caller fails closed. `approval` swaps the push gate's predicates for
 *  another act's (rule 13): `answers` reads an answer record's answers,
 *  `prompt` a typed prompt's text, and `act` is the act `denies` refuses. */
export function latestApproval(transcriptPath, { answers: answersApprove = isApproving, prompt: promptApproves = isPromptApproving, act = APPROVE_RE } = {}) {
  const lines = readFileSync(transcriptPath, 'utf8').split('\n');
  const found = []; // newest first: { uuid, approves, blocks }
  let answerSeen = false;
  let promptSeen = false;
  for (let i = lines.length - 1; i >= 0 && !(answerSeen && promptSeen); i--) {
    const l = lines[i];
    if (!l || l[0] !== '{') continue;
    let o;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    const answers = o?.toolUseResult?.answers;
    if (!answerSeen && o?.type === 'user' && answers && typeof answers === 'object' && !Array.isArray(answers)) {
      answerSeen = true;
      found.push({ uuid: o.uuid, cwd: o.cwd, approves: answersApprove(answers), blocks: true, answers });
    } else if (!promptSeen && isUserPrompt(o)) {
      promptSeen = true;
      const text = typedPromptText(o);
      if (text === null) found.push({ approves: false, blocks: true });
      else {
        const approves = !launchShaped(o) && promptApproves(text);
        found.push({
          uuid: o.uuid,
          cwd: o.cwd,
          approves: approves && assistantBefore(lines, i) ? approves : false,
          blocks: denies(text, act) || TYPED_REFUSE_RE.test(text),
        });
      }
    }
  }
  for (const r of found) {
    if (r.approves) return typeof r.uuid === 'string' ? { uuid: r.uuid, cwd: typeof r.cwd === 'string' ? r.cwd : null, approves: r.approves, answers: r.answers ?? null } : null;
    if (r.blocks) return null;
  }
  return null;
}

/** The state file's side table: `"<uuid>|<verb>"` -> the tool_use_id of the call
 *  that spent it, so a later gated call can refund a spend whose call errored. */
const IDS_KEY = '@ids';

// gh's error when a merge went through and its --delete-branch cleanup failed
// after it (a worktree holds the branch, #317): the ship happened, no refund.
const SHIPPED_ANYWAY = /failed to delete (?:local|remote) branch/;
const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : '');

/** The tool_use ids among `ids` whose transcript tool_result errored before
 *  shipping, in one read. An unreadable transcript or a torn line counts as no
 *  error: no refund is the safe answer. */
function erroredCalls(transcriptPath, ids) {
  const want = new Set(ids);
  const out = new Set();
  let text = '';
  try {
    text = readFileSync(transcriptPath, 'utf8');
  } catch {
    return out;
  }
  for (const l of text.split('\n')) {
    if (!l || l[0] !== '{' || !l.includes('"tool_result"')) continue;
    try {
      const content = JSON.parse(l)?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (b?.type === 'tool_result' && b.is_error === true && want.has(b.tool_use_id) && !SHIPPED_ANYWAY.test(resultText(b.content))) out.add(b.tool_use_id);
      }
    } catch {
      // torn line
    }
  }
  return out;
}

/** Keeps the newest 200 approval uuids, and their side-table ids. */
function trimState(state) {
  const ids = state[IDS_KEY] || {};
  const keys = Object.keys(state).filter((k) => k !== IDS_KEY);
  for (const k of keys.slice(0, Math.max(0, keys.length - 200))) {
    delete state[k];
    for (const v of Object.keys(ids)) if (v.startsWith(`${k}|`)) delete ids[v];
  }
}

/** Approval `uuid`'s spent verbs in `state`, `verb` refunded when the call
 *  that spent it errored; with the side-table and `verb`'s key in it. */
function spends(state, uuid, verb, transcriptPath) {
  const ids = state[IDS_KEY] || {};
  const idKey = `${uuid}|${verb}`;
  let entry = state[uuid] || [];
  if (entry.includes(verb) && ids[idKey] && erroredCalls(transcriptPath, [ids[idKey]]).has(ids[idKey])) {
    entry = entry.filter((v) => v !== verb);
    delete ids[idKey];
  }
  return { entry, ids, idKey };
}

/** Has `verb` already been spent against approval `uuid`? Records it spent on
 *  first use, with the spending call's `toolUseId`. A prior spend whose call's
 *  tool_result errored is refunded first — the push never happened. Self-trims
 *  to the newest 200 approval uuids. */
function spend(uuid, verb, file, toolUseId, transcriptPath) {
  const state = readState(file);
  const { entry, ids, idKey } = spends(state, uuid, verb, transcriptPath);
  if (entry.includes(verb)) return true;
  state[uuid] = [...entry, verb];
  if (toolUseId) ids[idKey] = toolUseId;
  state[IDS_KEY] = ids;
  trimState(state);
  writeState(file, state);
  return false;
}

// The tool_use ids a binding remembers; past this it can no longer be released.
const MAX_BOUND_CALLS = 50;

/** A state entry binding an approval to a branch (#305); an array is a
 *  one-shot approval's spent verbs. */
const isBound = (e) => e !== null && typeof e === 'object' && !Array.isArray(e) && typeof e.target === 'string';

/** Checks a canonical call (`{ target, use }`) against the binding `entry`
 *  (null: none yet, so this call binds). Returns null when it may run,
 *  `{ other }` naming the bound target, `{ merged }` once a merge under it
 *  used the approval up, or `{ again }` for a second create or merge. A
 *  create or merge whose call errored is refunded first (#147). A call
 *  without a tool_use_id makes its binding permanent, and so does a chain
 *  (#456): when it errors, its earlier calls may have shipped, so only its
 *  last call's create or merge is refundable. */
function bind(state, uuid, entry, { target, use, verbs, last = use }, file, toolUseId, transcriptPath) {
  const spent = entry ? ['merge', 'auto', 'create'].filter((k) => typeof entry[k] === 'string') : [];
  if (spent.length) {
    const errored = erroredCalls(transcriptPath, spent.map((k) => entry[k]));
    for (const k of spent) if (errored.has(entry[k])) delete entry[k];
  }
  if (entry?.merge) return { merged: entry.target };
  if (entry && entry.target !== target) return { other: entry.target, target };
  if (use.create && entry?.create) return { again: 'gh pr create', target };
  if ((use.merge || use.auto) && entry?.auto) return { again: 'gh pr merge', target };
  const next = entry ?? { target, calls: [] };
  const chain = (verbs?.length ?? 1) > 1;
  next.calls = toolUseId && !chain && Array.isArray(next.calls) && next.calls.length < MAX_BOUND_CALLS ? [...next.calls, toolUseId] : null;
  // A merge uses the approval up; an auto-merge uses up only the merge verb,
  // so CI-fix pushes still follow it; a create runs once.
  for (const k of ['create', 'auto', 'merge']) if (use[k]) next[k] = (last[k] && toolUseId) || true;
  delete state[uuid]; // re-inserted last: the newest binding survives the trim
  state[uuid] = next;
  trimState(state);
  writeState(file, state);
  return null;
}

/** 8. Approval `key`'s verdict on this gated call (`verbs`: one, or a canonical
 *  chain's): binds it when this is its first gated call and `readShip()`
 *  (canonicalShip, read only when needed) finds a canonical command, checks a
 *  bound approval's later calls, and spends one-shot (main's per-verb `spend`)
 *  otherwise. A binding whose every call errored is released first, so this
 *  call counts as a first. */
function shipGate(key, verbs, readShip, file, toolUseId, transcriptPath) {
  const state = readState(file);
  let entry = state[key];
  if (isBound(entry)) {
    const calls = Array.isArray(entry.calls) ? entry.calls : [];
    if (calls.length && erroredCalls(transcriptPath, calls).size === calls.length) {
      delete state[key];
      writeState(file, state);
      entry = undefined;
    }
  }
  if (entry === undefined || isBound(entry)) {
    const ship = readShip();
    if (!ship.why) return bind(state, key, entry ?? null, ship, file, toolUseId, transcriptPath);
    if (entry) return { lone: entry.target, why: ship.why };
  }
  // A chain is canonical, so a one-shot approval it can't bind has nothing to spend.
  if (verbs.length > 1) return { spent: verbs.join(' && ') };
  return spend(key, verbs[0], file, toolUseId, transcriptPath) ? { spent: verbs[0] } : null;
}

// A question led by an `<owner>/<repo>:` label ("Crawford-Young/claude-config:
// push, PR and merge?"), any case. A bare `<repo>:` or `Approval:` is no label:
// it names nothing the hook can check without trusting the filesystem.
const REPO_LABEL = /^\s*([a-z0-9][a-z0-9-]*)\/([a-z0-9._-]+)\s*:/i;

/** 8. An answer's scope for a call (#456): null when no question leads with an
 *  `<owner>/<repo>:` label, and one binding covers the whole answer, as
 *  before; else `{ slug, repo, answers }`: the call's repo (`slugOf()`, null
 *  when unread), its `owner/repo`, and the answers to the questions whose
 *  label names exactly that. */
function repoScope(answers, slugOf) {
  const labelled = Object.keys(answers ?? {}).map((q) => [q, REPO_LABEL.exec(q)]).filter(([, m]) => m);
  if (!labelled.length) return null;
  const slug = slugOf();
  // Exactly host/owner/repo: a `..` or extra segment could reach another repo.
  const parts = slug?.toLowerCase().split('/');
  const repo = parts?.length === 3 && !parts.some((p) => !p || p === '.' || p === '..') ? parts.slice(1).join('/') : null;
  const mine = labelled.filter(([, m]) => repo && `${m[1]}/${m[2]}`.toLowerCase() === repo);
  return { slug, repo, answers: Object.fromEntries(mine.map(([q]) => [q, answers[q]])) };
}

const askRemedy = (verb) =>
  `Ask the user with AskUserQuestion — give it an option that approves this ${verb} (answer wording like "push"/"PR"/"merge", without "hold"/"wait"/"no") — then retry. A prompt the user typed themselves approves the same way ("lgtm push and pr"); a message from an agent, another session, a hook or a tool never does. One approval covers each gated verb once — but a lone canonical command (\`git push <remote> <branch>\`, \`gh pr create …\`, \`gh pr merge …\`, no other steps, or an && chain of them for one branch) binds it to that branch for the whole ship (pushes, PR create, CI-fix pushes, merge) until the merge. Multi-repo: one question per repo, led by "<owner>/<repo>:".`;

/** 8. git push / gh pr create / gh pr merge need an approving answer in the
 *  transcript: bound to one branch's ship when its first gated call is a
 *  canonical command (a lone call, or a chain for one branch), else spent once
 *  per verb. In an answer with repo-labelled questions, a call takes the
 *  answers whose label names its repo, under its own binding (repoScope,
 *  #456). `transcriptPath` is read lazily — a non-gated command never touches disk here. `deps.prHead`
 *  replaces gh's PR head lookup (tests). */
export function pushGateReason(raw, cwd, transcriptPath, stateFile = pushGateStateFile(), toolUseId = undefined, tool = null, deps = {}) {
  const verbs = gatedVerbs(raw, cwd, tool);
  if (!verbs.length) return null;
  // Both readings must agree on the verbs, or the call is not canonical.
  let ship;
  const readShip = () => {
    if (ship) return ship;
    const s = canonicalShip(raw, cwd, tool, deps);
    const read = s.verbs ?? [s.verb];
    const same = read.length === verbs.length && [...read].sort().every((v, i) => v === [...verbs].sort()[i]);
    ship = s.why || same ? s : { why: `the guard reads it as ${verbs.join(', ')}, not ${read.join(', ')}` };
    return ship;
  };
  if (verbs.length > 1 && readShip().why) {
    return `This command holds ${verbs.length} gated verbs (${verbs.join(', ')}) and is not a canonical chain for one branch (${readShip().why}) — run each gated verb in its own Bash call, or chain lone calls for one branch with && (\`git push -u <remote> <branch> && gh pr create …\`), so each is checked against the user's approval. Nothing was spent.`;
  }
  const verb = verbs.join(' && ');

  if (!transcriptPath || !existsSync(transcriptPath)) {
    return `${verb} needs explicit user approval (CLAUDE.md: "Push, PR create, PR merge need explicit user approval (hook-gated); commits need none."), but there is no transcript to read it from. ${askRemedy(verb)}`;
  }

  let record;
  try {
    record = latestApproval(transcriptPath);
  } catch {
    return `${verb} needs explicit user approval, but the transcript could not be read. ${askRemedy(verb)}`;
  }

  if (!record) {
    return `${verb} needs explicit user approval; neither the user's latest typed prompt nor their latest AskUserQuestion answer approves it (a newer reply that doesn't approve overrides an older one that did). ${askRemedy(verb)}`;
  }

  let key = record.uuid;
  const scope = record.answers && repoScope(record.answers, () => readShip().target?.split('#')[0] ?? null);
  if (scope) {
    if (!scope.slug || !Object.keys(scope.answers).length) {
      return `The approving prompt asks per repo and names no question for ${scope.slug ?? `this call's repo (the guard could not read it: ${readShip().why}; run the call on its own)`} — ${verb} needs an answer whose question leads with its repo name. Nothing was spent. ${askRemedy(verb)}`;
    }
    // A refusal on any of the repo's own questions wins.
    if (!isApproving(scope.answers) || Object.values(scope.answers).some((v) => denies(v, APPROVE_RE))) {
      return `${verb} needs explicit user approval; the answer to the question naming ${scope.slug} does not approve it. ${askRemedy(verb)}`;
    }
    // One binding per owner/repo the labels name exactly.
    key = `${record.uuid}#${scope.repo}`;
    // An answer an earlier hook version already bound or spent whole stays that way.
    if (record.uuid in readState(stateFile)) {
      return `This approval already ships under the whole answer; ${verb} needs a new answer. Nothing was spent. ${askRemedy(verb)}`;
    }
  }
  const held = shipGate(key, verbs, readShip, stateFile, toolUseId, transcriptPath);
  if (held?.spent) return `${held.spent} already spent that approval — one push/PR per approving answer. ${askRemedy(verb)}`;
  if (held?.lone) {
    return `This approval covers ${held.lone}. After its first call, a push, PR create or merge under it must be a lone command — \`[cd <abs path> && ] git push [-u] <remote> <branch>\`, \`gh pr create … [--head <branch>]\`, \`gh pr merge <N|branch> …\`, optionally ending \`2>&1 | tail -N\`, or several of them for one branch joined by && — with no other steps (${held.why}). Run other steps in their own Bash call. Nothing was spent.`;
  }
  if (held?.merged) return `This approval's PR (${held.merged}) was merged, which used the approval up — ${verb} needs a new answer. ${askRemedy(verb)}`;
  if (held?.again) return `This approval already ran ${held.again} for ${held.target}; a second ${held.again} needs a new answer. ${askRemedy(verb)}`;
  if (held?.other) {
    return `This approval covers ${held.other} (the branch its first push/PR/merge shipped); ${verb} ships ${held.target}. A push, PR or merge of another branch needs its own answer. ${askRemedy(verb)}`;
  }
  return null;
}

// ---- 8. ship readiness (#386) --------------------------------------------------
// Beside the approval: the tree that ships is the tree that went green. A PR
// opens only on a commit qa.mjs stamped PASS (scripts/lib.mjs readQaStamp), and
// merges only when its head has check runs, all under CHECK_MAX_AGE_MS old, and
// is level with its base. Reads go through `gh api` (REST: cloud sessions have
// no `gh pr` or GraphQL); anything unread blocks.

const CHECK_MAX_AGE_MS = 60 * 60_000;
// A check run's conclusions that count as green.
const CHECK_GREEN = new Set(['success', 'neutral', 'skipped']);

/** A `gh api` GET of `path` on `host`, parsed, or null on any failure.
 *  `CLAUDE_SHIP_API_STUB` names a JSON file of path → response to answer from
 *  instead (hook-process tests; a missing path reads as a failure). */
function ghApiRead(host, path) {
  const stub = process.env.CLAUDE_SHIP_API_STUB;
  if (stub) {
    try {
      const map = JSON.parse(readFileSync(stub, 'utf8'));
      return Object.hasOwn(map, path) ? map[path] : null;
    } catch {
      return null;
    }
  }
  const args = ['api', ...(host === 'github.com' ? [] : ['--hostname', host]), path];
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (r.status !== 0 || r.error) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

/** The commit `refs/heads/<branch>` names in `dir`, or null. */
function localSha(dir, branch) {
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { encoding: 'utf8', timeout: 4000, windowsHide: true });
  const sha = r.status === 0 ? (r.stdout || '').trim() : '';
  return FULL_SHA.test(sha) ? sha : null;
}

const apiOf = (slug, deps) => {
  const [host, owner, repo] = slug.split('/');
  const read = deps.ghApi ?? ghApiRead;
  return { owner, get: (path) => read(host, `repos/${owner}/${repo}/${path}`) };
};

/** Why `gh pr create` (call `i` of `calls`) may not open its PR, or null. The
 *  commit is the one a push earlier in the chain sends, else the remote
 *  branch's head; its qa.mjs stamp is read where that commit was read. */
function createReady(calls, i, deps) {
  const c = calls[i];
  const push = calls.slice(0, i).findLast((x) => x.verb === 'git push');
  let sha;
  let dir;
  if (push) {
    sha = localSha(push.dir, push.branch);
    dir = push.dir;
    if (!sha) return `the guard could not read the commit ${push.branch} names in ${push.dir}`;
  } else {
    const ref = apiOf(c.slug, deps).get(`git/ref/heads/${c.branch}`);
    sha = ref?.object?.type === 'commit' && FULL_SHA.test(ref.object.sha ?? '') ? ref.object.sha : null;
    dir = c.dir;
    if (!sha) return `the guard could not read ${c.target}'s head on the remote (gh api)`;
  }
  const stamp = dir && currentBranch(dir) !== null ? (deps.stamp ?? readQaStamp)(dir, sha) : null;
  const at = `${sha.slice(0, 12)} (${c.target})`;
  if (stamp?.verdict === 'PASS') return null;
  if (stamp) return `gh pr create would open a PR on ${at}, whose qa.mjs verdict is FAIL: fix it, commit, and run qa.mjs again`;
  const where = dir && currentBranch(dir) !== null ? dir : 'no checkout (run it from the repo)';
  return `gh pr create would open a PR on ${at}, which has no qa.mjs PASS stamp in ${where}: run \`node ~/code/claude-config/scripts/qa.mjs <repo>\` on a clean tree at that commit`;
}

/** Did check run `a` start after `b`: by started_at when both have one, else by
 *  id. Null when neither tells them apart. */
function laterRun(a, b) {
  const [ta, tb] = [Date.parse(a?.started_at ?? ''), Date.parse(b?.started_at ?? '')];
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta > tb;
  if (typeof a?.id === 'number' && typeof b?.id === 'number' && a.id !== b.id) return a.id > b.id;
  return null;
}

const skippedRun = (r) => r?.status === 'completed' && r?.conclusion === 'skipped';

/** Does run `a` replace `b` as its suite's run of their name? A skipped run
 *  never replaces one that isn't; else the later; a tie keeps the one that
 *  isn't a finished green, so it fails closed. */
function replacesInSuite(a, b) {
  if (skippedRun(a) !== skippedRun(b)) return !skippedRun(a);
  return laterRun(a, b) ?? (a?.status !== 'completed' || !CHECK_GREEN.has(a?.conclusion));
}

/** A head's check runs as `{ current, twice }`. Within one check suite (a
 *  workflow run's re-run attempts share it) the latest run of each name counts.
 *  Across suites (a workflow on both push and pull_request, or two workflows
 *  with a job of one name) every suite's run counts, save a cancelled or stale
 *  (finished green over CHECK_MAX_AGE_MS before `now`) one that a later run of
 *  its name, finished green, not skipped and fresh, supersedes. A red run is
 *  never superseded. `twice`: the names that ran in more than one suite. A run
 *  with no name, or no suite, stands alone. */
function latestRuns(runs, now) {
  const age = (r) => now - Date.parse(r?.completed_at ?? r?.started_at ?? '');
  const freshGreen = (r) => r?.status === 'completed' && CHECK_GREEN.has(r?.conclusion) && !skippedRun(r) && age(r) <= CHECK_MAX_AGE_MS;
  const supersedable = (r) => r?.status === 'completed' && (r?.conclusion === 'cancelled' || (CHECK_GREEN.has(r?.conclusion) && age(r) > CHECK_MAX_AGE_MS));
  const byName = new Map();
  for (const r of runs) {
    const name = typeof r?.name === 'string' ? r.name : {};
    const id = r?.check_suite?.id;
    const suite = typeof id === 'number' || (typeof id === 'string' && id) ? id : {};
    if (!byName.has(name)) byName.set(name, new Map());
    const suites = byName.get(name);
    const had = suites.get(suite);
    if (!had || replacesInSuite(r, had)) suites.set(suite, r);
  }
  const current = [];
  const twice = new Set();
  for (const [name, suites] of byName) {
    const each = [...suites.values()];
    if (each.length > 1) twice.add(name);
    current.push(...each.filter((r) => !supersedable(r) || !each.some((s) => s !== r && freshGreen(s) && laterRun(s, r) === true)));
  }
  return { current, twice };
}

/** Why `gh pr merge` (call `i` of `calls`) may not merge, or null: its PR (by
 *  number, else the one open PR for its branch) needs check runs on its head,
 *  every one latestRuns keeps finished green and none older than
 *  CHECK_MAX_AGE_MS, and a head not behind its base. The guard reads that head
 *  before the chain runs, so a push earlier in the chain must send the commit
 *  already there. */
function mergeReady(calls, i, deps) {
  const c = calls[i];
  const api = apiOf(c.slug, deps);
  let pr;
  if (c.pr) pr = api.get(`pulls/${c.pr}`);
  else {
    const list = api.get(`pulls?head=${encodeURIComponent(`${api.owner}:${c.branch}`)}&state=open`);
    if (!Array.isArray(list)) return `the guard could not read the open PR for ${c.target} (gh api)`;
    if (list.length !== 1) return list.length ? `${c.target} has ${list.length} open PRs: name one by number` : `${c.target} has no open PR`;
    pr = api.get(`pulls/${list[0].number}`);
  }
  const n = c.pr ?? pr?.number ?? '?';
  const sha = pr?.head?.sha;
  const base = pr?.base?.ref;
  if (!FULL_SHA.test(sha ?? '') || !base) return `the guard could not read PR #${n}'s head and base (gh api)`;
  if (pr.head.ref !== c.branch) return `PR #${n}'s head is ${pr.head.ref}, which is not ${c.branch}`;
  const push = calls.slice(0, i).findLast((x) => x.verb === 'git push');
  if (push) {
    const sent = localSha(push.dir, push.branch);
    if (!sent) return `the guard could not read the commit ${push.branch} names in ${push.dir}`;
    if (sent !== sha) {
      return `this chain pushes ${sent.slice(0, 12)} (${push.target}) but PR #${n}'s head is ${sha.slice(0, 12)}: the guard read that head's checks before the push moves it, so the merge would land a commit CI has not run on. Run the push alone, wait for CI to go green on the new head, then merge`;
    }
  }
  const checks = api.get(`commits/${sha}/check-runs?per_page=100`);
  const runs = checks?.check_runs;
  if (!Array.isArray(runs) || typeof checks.total_count !== 'number' || runs.length < checks.total_count) return `the guard could not read every check run on PR #${n}'s head ${sha.slice(0, 12)} (gh api)`;
  if (!runs.length) return `PR #${n}'s head ${sha.slice(0, 12)} has no check runs: CI has not run on it (while Actions is off, every merge blocks — intended, #386)`;
  const now = (deps.now ?? Date.now)();
  const { current, twice } = latestRuns(runs, now);
  // A block on a name that ran in more than one suite asks for each suite's re-run.
  const both = (rs) => {
    const names = [...new Set(rs.filter((r) => twice.has(r.name)).map((r) => r.name))];
    return names.length ? ` (${names.join(', ')} ran in more than one check suite: re-run each workflow run that holds ${names.length > 1 ? 'one' : 'it'})` : '';
  };
  let oldest = Infinity;
  for (const r of current) {
    const t = Date.parse(r?.completed_at ?? r?.started_at ?? '');
    if (!Number.isFinite(t)) return `the guard could not read when check ${r?.name ?? '?'} on PR #${n} ran (gh api)`;
    oldest = Math.min(oldest, t);
  }
  const busy = current.filter((r) => r.status !== 'completed');
  if (busy.length) return `PR #${n}'s head ${sha.slice(0, 12)} has checks still running: ${busy.map((r) => r.name ?? '?').join(', ')}. Wait for them to finish green, then merge`;
  const red = current.filter((r) => !CHECK_GREEN.has(r.conclusion));
  if (red.length) return `PR #${n}'s head ${sha.slice(0, 12)} has checks that did not pass: ${red.map((r) => `${r.name ?? '?'} (${r.conclusion ?? 'no conclusion'})`).join(', ')}. Fix them, push, and merge once CI is green${both(red)}`;
  if (now - oldest > CHECK_MAX_AGE_MS) {
    const stale = current.filter((r) => now - Date.parse(r.completed_at ?? r.started_at) > CHECK_MAX_AGE_MS);
    return `PR #${n}'s checks are older than 60 minutes (the oldest ran ${Math.round((now - oldest) / 60_000)} min ago): re-run them, so the green is today's${both(stale)}`;
  }
  const cmp = api.get(`compare/${base}...${sha}`);
  if (typeof cmp?.behind_by !== 'number') return `the guard could not compare PR #${n}'s head with ${base} (gh api)`;
  if (cmp.behind_by > 0) return `PR #${n}'s head is ${cmp.behind_by} commits behind ${base}: update the branch, and merge once CI is green on it`;
  return null;
}

/** Does gh call `args` (every word after `gh`) ask for `gh pr <action>`'s help?
 *  Only a `--help`/`-h` no earlier flag can take as its value, before any `--`:
 *  a flag the guard doesn't read may take the next word, so it ends the scan. */
function asksHelp(action, args) {
  const [value, bool] = action === 'create' ? [CREATE_VALUE, CREATE_BOOL] : [MERGE_VALUE, MERGE_BOOL];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') return true;
    if (a === '--') return false;
    if (!a.startsWith('-') || bool.has(a) || (a.startsWith('--') && a.includes('='))) continue;
    if (!value.has(a)) return false;
    i++;
  }
  return false;
}

/** Is every `gh pr create`/`merge` in `raw` — `n` of them — a help call, read
 *  off the canonical tokenizer's words? A command it can't lex is not: a
 *  `# --help` is a shell comment gh never sees. */
function helpOnly(raw, tool, n) {
  const lexed = shipTokens(String(raw ?? ''), tool === 'PowerShell');
  if (lexed.why) return false;
  const calls = [[]];
  for (const t of lexed.tokens) {
    if (t.op) calls.push([]);
    else if (t.word !== undefined) calls.at(-1).push(t.word);
  }
  const pr = calls
    .filter((w) => w[0] === 'gh')
    .map((w) => {
      const nonFlag = w.slice(1).filter((a, i, all) => !a.startsWith('-') && !/^(?:-R|--repo)$/.test(all[i - 1]));
      return { sub: nonFlag[0], action: nonFlag[1], args: w.slice(1) };
    })
    .filter((c) => c.sub === 'pr' && (c.action === 'create' || c.action === 'merge'));
  return pr.length === n && pr.every((c) => asksHelp(c.action, c.args));
}

/** shipCalls on `raw` up to its last gated call, when only non-gated steps
 *  follow that call after a `&&` or `;`: they run once it is done, so they
 *  can't change what it ships. Null when no such cut reads. */
function shipHead(raw, cwd, tool, deps) {
  const text = String(raw ?? '');
  for (const t of shipTokens(text, tool === 'PowerShell').tokens) {
    if ((t.op !== '&&' && t.op !== ';') || gatedVerbs(text.slice(t.end), cwd, tool).length) continue;
    const head = shipCalls(text.slice(0, t.at), cwd, tool, deps);
    return head.why ? null : head;
  }
  return null;
}

/** 8. Why a `gh pr create` or `gh pr merge` in `raw` may not ship yet (#386), or
 *  null; a lone push, `--disable-auto`, a `--help`/`-h` call and every non-gated
 *  command read nothing. Non-gated steps after the last gated call are let
 *  through (shipHead); anything before it must be canonical. Runs before the
 *  approval check, so a block never spends an approval.
 *  `deps`: `ghApi(host, path)` (default `gh api`), `now()`, `stamp(dir, sha)`
 *  and canonicalShip's `prHead`. */
export function shipReadyReason(raw, cwd, tool = null, deps = {}) {
  const verbs = gatedVerbs(raw, cwd, tool);
  const prVerbs = verbs.filter((v) => v !== 'git push');
  if (!prVerbs.length) return null;
  // Help ships nothing; the approval gate still reads it as main does.
  if (helpOnly(raw, tool, prVerbs.length)) return null;
  let read = shipCalls(raw, cwd, tool, deps);
  if (read.why) read = shipHead(raw, cwd, tool, deps) ?? read;
  const seen = read.calls?.map((c) => c.verb).sort().join() ?? '';
  const why = read.why ?? (seen === [...verbs].sort().join() ? null : `the guard reads it as ${verbs.join(', ')}`);
  // pushGateReason blocks every such multi-verb command unspent, in its own words.
  if (why && verbs.length > 1) return null;
  if (why) {
    // A lone --disable-auto merges nothing; only canonicalShip could tell, so a
    // command it can't read stays blocked.
    return `${prVerbs.join(' and ')} ships only a verified head, and the guard can't read which commit or PR this command ships (${why}). Run it as a lone canonical command — \`gh pr create … [--head <branch>]\`, \`gh pr merge <N|branch> …\`, optionally after \`git push <remote> <branch> &&\` — #386. Nothing was spent.`;
  }
  for (const [i, c] of read.calls.entries()) {
    let reason = null;
    if (c.verb === 'gh pr create') reason = createReady(read.calls, i, deps);
    else if (c.verb === 'gh pr merge' && (c.use.merge || c.use.auto)) reason = mergeReady(read.calls, i, deps);
    if (reason) return `${reason} (#386). Nothing was spent.`;
  }
  return null;
}

// Wraps a heredoc body's placeholder in issueBodyReason's text.
const HEREDOC_MARK = '\u0001';
// Unquoted text that can run a step again or alongside: a loop or function
// keyword, a `f()` definition, a ForEach, or a background `&` (not `&&`, `2>&1`, `&>`).
const RUNS_AGAIN = /(?:^|[\s;&|({])(?:for|foreach|while|until|do|function|filter|ForEach-Object)(?![\w-])|\w\s*\(\s*\)|%\s*\{|\.ForEach\s*\(|(?<![&>|<])&(?![&>])/i;

const rewriteRemedy = (n) =>
  `An issue body is only ticked or added to: put the correction in a comment instead (\`gh issue comment ${n ?? '<N>'} --body-file <file>\`). A rewrite needs the user's approval naming the issue (#${n ?? '<N>'}) — an AskUserQuestion answer ("rewrite #${n ?? '<N>'}") or a prompt they type themselves — which allows one rewrite in the repo it names ("rewrite owner/repo#${n ?? '<N>'}"), else in the repo of the dir it was given in; a message from an agent, a hook or a tool never approves.`;

// Rule 13's spend keys for issue `n`: `issue-body <repo>#N`, or `issue-body #N`
// when the repo went unresolved (the approval's dir, no repo named).
const bodyKey = (n) => new RegExp(`^issue-body (?:[^\\s#]+)?#${n}$`);

/** Has issue `n` been rewritten under approval `uuid` in `state`, under
 *  either key form? A spend whose call errored is refunded first. */
function bodySpent(state, uuid, n, transcriptPath) {
  const isKey = (v) => typeof v === 'string' && bodyKey(n).test(v);
  for (const v of (Array.isArray(state[uuid]) ? state[uuid] : []).filter(isKey)) {
    const { entry, ids } = spends(state, uuid, v, transcriptPath);
    state[uuid] = entry;
    state[IDS_KEY] = ids;
  }
  return Array.isArray(state[uuid]) && state[uuid].some(isKey);
}

/** spend, for rule 13: one rewrite of #`n` per approval, whichever key form spent it. */
function bodySpend(uuid, n, verb, file, toolUseId, transcriptPath) {
  const state = readState(file);
  if (bodySpent(state, uuid, n, transcriptPath)) return true;
  const ids = state[IDS_KEY] || {};
  state[uuid] = [...(Array.isArray(state[uuid]) ? state[uuid] : []), verb];
  if (toolUseId) ids[`${uuid}|${verb}`] = toolUseId;
  state[IDS_KEY] = ids;
  trimState(state);
  writeState(file, state);
  return false;
}

const samePath = (a, b) => (process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

/** 13. A `gh issue edit --body/--body-file` that drops or rewords a non-blank
 *  line of the issue's live body or adds a `<!--` (bodyChange), or whose live or new body
 *  can't be read, needs the user's approval naming the issue; ticking a box
 *  and adding lines with no `<!--` pass. The approval is the push gate's (latestApproval
 *  with rule 13's predicates), applies only in its own repo (the one it
 *  names, else gh's in its record's dir; unequal or unresolvable blocks),
 *  and is spent once per issue in its own state file —
 *  or, given a `deps.pending` array, pushed onto it as a spend to run once
 *  every other check has passed (a blocked command never spends). The live
 *  body is read only for a body edit; `deps.liveBody` replaces gh's read
 *  and `deps.repoOf` gh's repo lookup (tests). A body file is read only when every other step runs after gh
 *  reads it — a trailing tail/head/jq stage that redirects no output to a
 *  file, or a later pipeline with no loop,
 *  function or background job in the command (location changes don't
 *  count): an earlier or concurrent step may write it first. In bash a
 *  "$(cat <<'EOF' … EOF\n)" body (HEREDOC_SUB) is read as its heredoc's text.
 *  A `gh api` call that writes an issue body (apiCall, gqlBodyWrite; a
 *  graphql query it can't read counts) is blocked outright: no approval
 *  opens it, and the reason points at `gh issue edit --body-file`. */
export function issueBodyReason(raw, cwd, transcriptPath, stateFile = issueBodyStateFile(), toolUseId = undefined, tool = null, deps = {}) {
  const liveBody = deps.liveBody ?? liveIssueBody;
  const held = []; // each body edit that needs approval: { n, line }, { n, opener } or { n, why }
  // Each heredoc body becomes a quoted placeholder word, read back below.
  const heredocs = [];
  let text = raw;
  if (tool !== 'PowerShell') {
    for (let i = text.indexOf('"$(cat <<'); i >= 0; i = text.indexOf('"$(cat <<', i + 1)) {
      const sub = heredocSub(text, i);
      if (sub?.body === undefined) continue;
      const mark = `"${HEREDOC_MARK}${heredocs.push(sub.body) - 1}${HEREDOC_MARK}"`;
      text = text.slice(0, i) + mark + text.slice(sub.end);
    }
  }
  const all = commands(stripHeredocs(text), newScope(cwd, tool));
  // A loop, function or background job may run a later step before (or
  // beside) a body file's read: then no step runs safely after it.
  const repeats = RUNS_AGAIN.test(stripHeredocs(text).replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""'));
  // gh reads GH_REPO's repo over the cwd's, and GH_HOST's host for a target
  // that names none; the guard follows neither.
  const ghRepo = /\bGH_REPO\b/.test(raw);
  const ghHost = /\bGH_HOST\b/.test(raw);
  // A heredoc placeholder in `s` (a `${flag}` value) read back as its text: `{ text }` or `{ why }`.
  const unmark = (s, flag) => {
    if (!s?.includes(HEREDOC_MARK)) return { text: s };
    const at = new RegExp(`^${HEREDOC_MARK}(\\d+)${HEREDOC_MARK}$`).exec(s);
    return at ? { text: heredocs[Number(at[1])] } : { why: `its ${flag} value joins a heredoc to other text, which the guard can't read` };
  };
  // The file `file` (a `what`) that call `c` reads, as `{ text }` or `{ why }`.
  // Read only when every other step runs once gh has read it — a trailing
  // tail/head/jq stage that redirects no output to a file, a later pipeline
  // (`&& echo done`), or a group's lone `}` (it runs nothing): any other step
  // may write it first. A stage starts beside gh, so its `>`, `>>`, `>|`, `&>`
  // or `N>file` may truncate the file before gh reads it; an fd dup (`2>&1`,
  // `2>& 1`, `>&2`) and `>/dev/null`, `/dev/stdout` or `/dev/stderr` write no file.
  const writesFile = (o) => {
    const rw = words(o.text, true).map((w) => w.replace(/"(?:[^"\\]|\\[\s\S])*"|'[^']*'/g, '""'));
    return rw.some((w, i) => {
      const at = w.indexOf('>');
      if (at < 0) return false;
      let to = w.slice(at).replace(/^>[>|]?/, '') || (rw[i + 1] ?? '');
      if (to === '&') to += rw[i + 1] ?? '';
      return !/^(?:&(?:\d+|-)|\/dev\/(?:null|stdout|stderr))$/.test(to);
    });
  };
  const readFile = (c, file, what) => {
    const at = all.indexOf(c);
    const after = (o, i) =>
      (o.cmd === '}' && o.words.length === 1) ||
      (o.pipe === c.pipe && o.seg > c.seg && /^(?:tail|head|jq)$/i.test(o.cmd) && !writesFile(o)) ||
      (i > at && o.top !== c.top && !repeats);
    if (!all.every((o, i) => o === c || after(o, i))) return { why: `its ${what} ${file} is read before the command's other steps run, which may write it — run the edit in a Bash call of its own` };
    const path = toDir(c.dir, gitBashTmp(file, c.tool));
    try {
      return { text: readFileSync(typeof path === 'string' ? path : '', 'utf8') };
    } catch {
      return { why: `its ${what} ${file} could not be read` };
    }
  };
  // A `gh api` call that writes an issue body: the guard can't check it, and no approval opens it.
  const apiRoute = (n) =>
    `no approval opens it. Write the body with \`gh issue edit ${/^\d+$/.test(n ?? '') ? n : '<N>'} --body-file <file>\`, which rule 13 checks against the live body.`;
  const apiReason = (api, c) => {
    if (api.n !== undefined) return `This \`gh api\` call writes the body of issue ${api.n}, which the guard can't check — ${apiRoute(api.n)}`;
    if (api.why) return `This \`gh api\` call may write an issue body, which the guard can't check (${api.why}) — ${apiRoute(null)}`;
    for (const q of api.queries) {
      let { text, why } = q;
      if (q.file !== undefined) ({ text, why } = readFile(c, q.file, 'query file'));
      if (!why) ({ text, why } = unmark(text, 'query'));
      if (why) return `This \`gh api graphql\` call can't be checked for an issue body write (${why}) — ${apiRoute(null)}`;
      if (gqlBodyWrite(text, api.keys)) return `This \`gh api graphql\` call's updateIssue mutation writes an issue body, which the guard can't check — ${apiRoute(null)}`;
    }
    return null;
  };
  for (const c of all) {
    if (!/^gh$/i.test(c.cmd)) continue;
    // The call's words end its clause's: wrappers and prefixes come off the
    // front, a group's lone `)` off the end. Quotes kept, to read the body.
    const rw = callWords(c.text, c.tool, true);
    const k = rw.length - c.words.length - (/^\)+$/.test(rw.at(-1) ?? '') ? 1 : 0);
    const lined = k >= 0 && c.words.every((x, i) => i === 0 || i === c.words.length - 1 || words(rw[k + i], false, c.tool).join(' ') === x);
    const raws = lined ? rw.slice(k + 1, k + c.words.length) : null;
    if (raws?.length) {
      // The `)`s a group's close left on the last word come off it too, as the walk took them off c.words.
      const last = raws.at(-1);
      const cut = Math.min(last.match(/\)*$/)[0].length, words(last, false, c.tool).join(' ').length - c.words.at(-1).length);
      if (cut > 0) raws[raws.length - 1] = last.slice(0, -cut);
    }
    const api = apiCall(c.words.slice(1), raws, c.tool);
    if (api) {
      const blocked = apiReason(api, c);
      if (blocked) return blocked;
      continue;
    }
    const edit = bodyEdit(c.words.slice(1), raws, c.tool);
    if (!edit) continue;
    const dir = typeof c.dir === 'string' ? c.dir : null;
    let { text: next, why } = edit.body;
    if (!why) ({ text: next, why } = unmark(next, '--body'));
    if (edit.body.file !== undefined) ({ text: next, why } = readFile(c, edit.body.file, 'body file'));
    for (const t of edit.targets.length ? edit.targets : [null]) {
      // The edit's repo, for its approval: named, else gh's from `dir`; unknown under a GH_REPO or GH_HOST the target doesn't override.
      const at = t && { n: t.number, repo: t.repo, dir, unknownRepo: (ghRepo && !t.repo) || (ghHost && !t.host) };
      if (!t) held.push({ n: null, why: "the guard can't read which issue it edits — name it by number" });
      else if (why) held.push({ ...at, why });
      else if (ghRepo && !t.repo) held.push({ ...at, why: 'a GH_REPO in the command picks the repo gh edits, which the guard does not follow — name the repo with -R <owner/repo>' });
      else if (ghHost && !t.host) held.push({ ...at, why: "a GH_HOST in the command picks the host gh edits, which the guard does not follow — name the host with -R <host/owner/repo> or the issue's URL" });
      else {
        let live = null;
        // A cd the guard couldn't follow leaves the repo gh resolves unknown.
        if (t.repo || dir) {
          try {
            live = liveBody({ number: t.number, repo: t.repo, cwd: dir ?? cwd });
          } catch {
            live = null;
          }
        }
        const lost = typeof live === 'string' ? bodyChange(live, next) : { why: `the live body of #${t.number} could not be read` };
        if (lost) held.push({ ...at, ...lost });
      }
    }
  }
  if (!held.length) return null;
  const issue = (h) => (h.n ? `#${h.n}` : 'an issue');
  const what = (h) =>
    h.line !== undefined
      ? `This \`gh issue edit\` drops or rewords a line of ${issue(h)}'s live body: "${h.line}".`
      : h.opener !== undefined
        ? `This \`gh issue edit\` adds an HTML comment opener (\`<!--\`) to ${issue(h)}'s body outside a code span or fence, which may hide the lines after it: "${h.opener}".`
        : `This \`gh issue edit\` of ${issue(h)} can't be checked: ${h.why}.`;
  if (held.length > 1) {
    return `This command rewrites ${held.length} issue bodies (${held.map(issue).join(', ')}) — run each in its own Bash call, so each is checked against the user's approval on its own. Nothing was spent. ${what(held[0])} ${rewriteRemedy(held[0].n)}`;
  }
  const [h] = held;
  const base = `${what(h)} ${rewriteRemedy(h.n)}`;
  if (!h.n) return base;
  if (!transcriptPath || !existsSync(transcriptPath)) return `${base} There is no transcript to read an approval from.`;
  let record;
  try {
    record = latestApproval(transcriptPath, bodyApproval(h.n));
  } catch {
    return `${base} The transcript could not be read.`;
  }
  if (!record) return `${base} Neither the user's latest typed prompt nor their latest AskUserQuestion answer approves a rewrite of #${h.n} (a newer reply that doesn't approve overrides an older one that did).`;
  // The approval applies only in its own repo: the one it names, else gh's in
  // its record's dir. With no repo named on either side and the edit in that
  // dir, the two are the same and gh is never asked.
  const named = Array.isArray(record.approves) ? record.approves : [null];
  const recordDir = record.cwd || cwd;
  let verb = `issue-body #${h.n}`;
  if (h.unknownRepo || h.repo || !named.includes(null) || !h.dir || !samePath(h.dir, recordDir)) {
    const repoOf = deps.repoOf ?? issueRepoOf;
    const resolved = new Map();
    const resolveIn = (d) => {
      if (!resolved.has(d)) {
        let r = null;
        try {
          r = d ? repoOf(d) : null;
        } catch {
          r = null;
        }
        resolved.set(d, typeof r === 'string' && r ? repoKey(r) : null);
      }
      return resolved.get(d);
    };
    const editRepo = h.unknownRepo ? null : h.repo ? repoKey(h.repo) : resolveIn(h.dir);
    const approved = named.map((r) => r ?? resolveIn(recordDir));
    if (!editRepo || (!approved.includes(editRepo) && approved.includes(null))) {
      return `${base} The guard can't tell which repo ${editRepo ? 'that approval' : 'this edit'} is in, so it can't match the approval to the edit — name the repo on both sides: an approval naming owner/repo#${h.n} and the edit's -R owner/repo.`;
    }
    if (!approved.includes(editRepo)) {
      return `${base} That approval is for #${h.n} in ${approved.join(' or ')}; this edit is #${h.n} in ${editRepo}. A rewrite there needs an approval naming it ("rewrite ${editRepo}#${h.n}").`;
    }
    verb = `issue-body ${editRepo}#${h.n}`;
  }
  const spent = `${base} That approval was already spent on a rewrite of #${h.n} — one rewrite per approval.`;
  if (!deps.pending) return bodySpend(record.uuid, h.n, verb, stateFile, toolUseId, transcriptPath) ? spent : null;
  if (bodySpent(readState(stateFile), record.uuid, h.n, transcriptPath)) return spent;
  deps.pending.push(() => (bodySpend(record.uuid, h.n, verb, stateFile, toolUseId, transcriptPath) ? spent : null));
  return null;
}

// ---- stateful rules ---------------------------------------------------------

function currentBranch(repo) {
  const r = spawnSync('git', ['-C', repo, 'branch', '--show-current'], { encoding: 'utf8', timeout: 4000 });
  return r.status === 0 ? (r.stdout || '').trim() : null;
}

/** 6. The first git call that would switch, restore or commit on the
 *  claude-config main checkout, as its block reason, or null. */
export function branchRules(raw, cwd, tool = null) {
  for (const g of gitCalls(scrub(raw), cwd, tool)) {
    // Each repo the call may run in: a failed cd leaves the shell where it was (#382).
    for (const repo of [g.repo, ...g.alts]) {
      const reason = callRule({ ...g, repo });
      if (reason) return reason;
    }
  }
  return null;
}

function callRule({ sub, args, repo }) {
  const isCommit = sub === 'commit';
  // A file restore (`checkout -- <path>`, `checkout .`, `restore` that touches the
  // worktree) — `restore --staged` alone only unstages and is left alone.
  const has = (...f) => args.some((a) => f.includes(a));
  // `checkout-index --force` overwrites tracked files from the index, the same
  // as `checkout -- <path>` (#330). Without -f it refuses existing files, so it
  // stays allowed. Short flags can be bundled (-fa, -af).
  const forced = args.some((a) => a === '--force' || /^-[a-z]*f[a-z]*$/.test(a));
  const isRestore =
    (sub === 'checkout' && has('--', '.')) ||
    (sub === 'restore' && !(has('--staged', '-S') && !has('--worktree', '-W'))) ||
    (sub === 'checkout-index' && forced);
  const isSwitch = (sub === 'checkout' || sub === 'switch') && !isRestore;
  if (!isCommit && !isSwitch && !isRestore) return null;
  // No info, or a cd the guard couldn't read: fail open.
  if (typeof repo !== 'string') return null;
  const cfgMain = process.env.CLAUDE_CONFIG_REPO || join(workspaceRoot(), 'claude-config');
  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  // The repo git would act on, through any junction: a subdir of the main
  // checkout is the main checkout; a worktree under it is its own toplevel.
  const top = toplevel(real(repo));
  if (!top || !same(top.dir, real(cfgMain))) return null;
  const branch = currentBranch(repo);
  if (branch === null) return null; // not a repo / git unavailable — fail open
  if (isRestore) {
    return `No file restores on the claude-config main checkout: it holds other sessions' uncommitted live edits, and a restore discards theirs along with yours. Undo your own change with the Edit tool; after a merge, scripts/land.mjs sync does the restore safely.`;
  }
  if (isSwitch) {
    return `The claude-config main checkout is the live junction surface — it never leaves main. Use scripts/land.mjs (ephemeral worktree) to commit, or work in a worktree.`;
  }
  if (branch === 'main') {
    return `No commits in the claude-config main checkout: it holds other sessions' uncommitted live edits, which a commit there sweeps in or strands, and a local commit on main breaks land.mjs sync's fast-forward. Commit in a worktree, or land the change with scripts/land.mjs start.`;
  }
  return null;
}

// ---- main (only when executed as a hook, so tests can import the rules) -----

/** The hook's checks on one payload, in order; the first that blocks exits. */
function guard(payload) {
  const cmd = payload?.tool_input?.command || '';
  const cwd = payload?.cwd || payload?.tool_input?.cwd || process.cwd();
  const tool = payload?.tool_name;
  // Push last: a blocked command never spends a push approval. Rule 13
  // decides here but spends at the end, once every check has passed.
  const pending = [];
  const reason =
    staticCheck(cmd, cwd, tool) ||
    branchRules(cmd, cwd, tool) ||
    issueBodyReason(cmd, cwd, payload?.transcript_path, undefined, payload?.tool_use_id, tool, { pending }) ||
    shipReadyReason(cmd, cwd, tool) ||
    pushGateReason(cmd, cwd, payload?.transcript_path, undefined, payload?.tool_use_id, tool);
  if (reason) block(reason);
  // Last, so a command another rule blocks never spends the clearance.
  const billed = billedLaunch(cmd);
  if (billed) {
    const ok = consumeClearance();
    logBilled(`${ok ? 'ALLOW' : 'BLOCK'} shell model=${billed}`);
    if (!ok) {
      block(
        `A shell-launched claude on "${billed}" is usage-billed and needs per-run user clearance: ask the user to reply with "FABLE OK" (grants one billed act for 30 minutes), then re-run.`,
      );
    }
  }
  for (const settle of pending) {
    const spent = settle();
    if (spent) block(spent);
  }
}

if (isMain(import.meta.url)) {
  run(
    'bash-guard',
    (payload) => {
      try {
        guard(payload);
      } catch (err) {
        // Unreadable is a verdict of its own, not a guard crash.
        if (err instanceof UnreadableError) block(err.message);
        throw err;
      }
    },
    { failClosed: true },
  );
}
