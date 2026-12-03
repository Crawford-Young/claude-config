// node --test scripts/test/clip-edit-fonts.test.mjs
// Cross-platform font resolution in skills/clip-edit/scripts/common.py (Windows preserved,
// Linux/macOS fallbacks, env overrides, lazy FONT_BOLD, clear SystemExit when missing).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './_spawn.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPTS_DIR = join(ROOT, 'skills', 'clip-edit', 'scripts');

function findPython() {
  const attempts = [
    ['python3', ['-B', '-I']],
    ['python', ['-B', '-I']],
    ['uv', ['run', '--no-project', 'python', '-B', '-I']],
  ];
  for (const [cmd, prefix] of attempts) {
    const r = spawnSync(cmd, [...prefix, '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim() === '3') return { cmd, prefix };
  }
  return null;
}

const PY = findPython();
const skip = PY ? false : 'python3 not available';

function runPy(code, envOverrides = {}) {
  const env = { ...process.env };
  delete env.CLIP_EDIT_FONT;
  delete env.CLIP_EDIT_UI_FONT;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const setup = `import sys; sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})\n`;
  return spawnSync(PY.cmd, [...PY.prefix, '-c', setup + code], { encoding: 'utf8', env });
}

test('env overrides resolve existing files for bold, FONT_BOLD, and ui', { skip }, () => {
  const dir = tempDir('clip-edit-fonts-');
  const boldFile = join(dir, 'custom-bold.ttf');
  const uiFile = join(dir, 'custom-ui.ttf');
  writeFileSync(boldFile, 'stub');
  writeFileSync(uiFile, 'stub');

  const r = runPy(
    `import json, common
print(json.dumps({
  "bold": common.font_path("bold"),
  "default": common.font_path(),
  "attr": common.FONT_BOLD,
  "ui": common.font_path("ui"),
}))`,
    { CLIP_EDIT_FONT: boldFile, CLIP_EDIT_UI_FONT: uiFile },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    bold: boldFile,
    default: boldFile,
    attr: boldFile,
    ui: uiFile,
  });
});

test('env override pointing to a missing file raises SystemExit naming the env var', { skip }, () => {
  const dir = tempDir('clip-edit-fonts-');
  const missing = join(dir, 'does-not-exist.ttf');

  for (const [kind, envVar] of [
    ['bold', 'CLIP_EDIT_FONT'],
    ['ui', 'CLIP_EDIT_UI_FONT'],
  ]) {
    const r = runPy(`import common; common.font_path(${JSON.stringify(kind)})`, { [envVar]: missing });
    assert.notEqual(r.status, 0, `${kind} should fail when ${envVar} is missing`);
    assert.match(r.stderr, new RegExp(envVar));
    assert.match(r.stderr, /does-not-exist\.ttf/);
  }
});

test('Windows paths take priority over Linux/macOS fallbacks when present', { skip }, () => {
  const r = runPy(`import json, os, common
present = {
  "C:/Windows/Fonts/arialbd.ttf",
  "C:/Windows/Fonts/seguisb.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
}
os.path.isfile = lambda p: p in present
print(json.dumps({
  "bold": common.font_path("bold"),
  "attr": common.FONT_BOLD,
  "ui": common.font_path("ui"),
}))`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    bold: 'C:/Windows/Fonts/arialbd.ttf',
    attr: 'C:/Windows/Fonts/arialbd.ttf',
    ui: 'C:/Windows/Fonts/seguisb.ttf',
  });
});

test('falls back through Linux and macOS paths in order for bold and ui', { skip }, () => {
  const r = runPy(`import json, os, common
def pick(kind, present):
  os.path.isfile = lambda p: p in present
  return common.font_path(kind)

print(json.dumps({
  "bold_lib": pick("bold", {
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  }),
  "bold_dejavu": pick("bold", {
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
  }),
  "bold_mac": pick("bold", {
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
  }),
  "ui_lib_bold": pick("ui", {
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
  }),
  "ui_lib_reg": pick("ui", {
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  }),
  "ui_dejavu_reg": pick("ui", {
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  }),
  "ui_mac": pick("ui", {
    "/System/Library/Fonts/Supplemental/Arial.ttf",
  }),
}))`);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    bold_lib: '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    bold_dejavu: '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    bold_mac: '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
    ui_lib_bold: '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    ui_lib_reg: '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    ui_dejavu_reg: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    ui_mac: '/System/Library/Fonts/Supplemental/Arial.ttf',
  });
});

test('import succeeds with no fonts present; font_path raises clear SystemExit', { skip }, () => {
  const r = runPy(`import os
os.path.isfile = lambda _p: False
import common
for kind, env_var in [("bold", "CLIP_EDIT_FONT"), ("ui", "CLIP_EDIT_UI_FONT")]:
  try:
    common.font_path(kind)
  except SystemExit as e:
    msg = str(e)
    assert env_var in msg, f"{env_var} missing from: {msg}"
    assert kind in msg, f"{kind} missing from: {msg}"
  else:
    raise AssertionError(f"expected SystemExit for {kind}")
print("OK")`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'OK');
});

test('unknown font kind raises ValueError', { skip }, () => {
  const r = runPy(`import common
try:
  common.font_path("italic")
except ValueError as e:
  assert "italic" in str(e)
else:
  raise AssertionError("expected ValueError")
print("OK")`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'OK');
});

test('no clip-edit script hardcodes C:/Windows/Fonts outside common.py', () => {
  for (const script of ['call_screen.py', 'captions.py', 'mask.py']) {
    const src = readFileSync(join(SCRIPTS_DIR, script), 'utf8');
    assert.doesNotMatch(src, /C:\/Windows\/Fonts/i, `${script} should use common.font_path`);
  }
});

test('host resolves existing font files for bold and ui when system fonts exist', { skip }, () => {
  const r = runPy(`import json, os, common
try:
  out = {"bold": common.font_path("bold"), "ui": common.font_path("ui")}
except SystemExit as e:
  out = {"missing": str(e)}
print(json.dumps(out))`);
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(r.stdout);
  if (res.missing) return; // minimal container without fonts
  assert.ok(existsSync(res.bold), `resolved bold font does not exist: ${res.bold}`);
  assert.ok(existsSync(res.ui), `resolved ui font does not exist: ${res.ui}`);
});
