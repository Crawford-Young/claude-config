// node --test scripts/test/setup-antigravity.test.mjs
// setup-antigravity.sh against a throwaway checkout root and HOME: ~/.bashrc guard strip,
// ~/code link, setup.sh standards/docs wiring, Gemini-pillar skill materialization, idempotence,
// and .agents/environment.json contract. Apt installs are skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './_spawn.mjs';

const SRC = fileURLToPath(new URL('../../', import.meta.url));
const skip = process.platform === 'win32' ? 'bash symlink bootstrap is Linux-only' : false;

/** A checkout root holding a copy of this repo's bootstrap inputs. */
function sandbox() {
  const base = realpathSync(tempDir('setup-antigravity-'));
  const root = join(base, 'user');
  const home = join(base, 'home');
  const repo = join(root, 'claude-config');
  mkdirSync(repo, { recursive: true });
  mkdirSync(home);
  for (const item of ['setup.sh', 'setup-antigravity.sh', 'workspace', 'skills', 'agents', 'rules']) {
    cpSync(join(SRC, item), join(repo, item), { recursive: true });
  }
  const run = () =>
    spawnSync('bash', [join(repo, 'setup-antigravity.sh')], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, SETUP_ANTIGRAVITY_SKIP_APT: '1' },
    });
  return { base, root, home, repo, run };
}

test('links ~/code, wires docs, strips bashrc guard, materializes Gemini-pillar skills, and is idempotent', { skip }, () => {
  const s = sandbox();
  const bashrcPath = join(s.home, '.bashrc');
  writeFileSync(
    bashrcPath,
    [
      '# ~/.bashrc',
      'case $- in',
      '    *i*) ;;',
      '      *) return;;',
      'esac',
      'alias ll="ls -la"',
      '',
    ].join('\n'),
  );

  const r1 = s.run();
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(readlinkSync(join(s.home, 'code')), s.root);
  assert.ok(existsSync(join(s.home, 'code', 'CLAUDE.md')));
  assert.ok(existsSync(join(s.home, 'code', 'docs', 'web', 'STACK.md')));

  const bashrc1 = readFileSync(bashrcPath, 'utf8');
  assert.doesNotMatch(bashrc1, /case \$- in/);
  assert.match(bashrc1, /alias ll="ls -la"/);
  assert.equal(
    bashrc1.split('\n').filter((l) => l === 'export PATH="$HOME/.local/bin:$PATH"').length,
    1,
  );

  for (const name of ['clip-edit', 'yak-voice', 'visual-asset-gates', 'new-component', 'agent-factory', 'qa', 'git-ops']) {
    const skillMd = join(s.home, '.agents', 'skills', name, 'SKILL.md');
    assert.ok(existsSync(skillMd), skillMd);
    assert.ok(!lstatSync(skillMd).isSymbolicLink(), `${name}/SKILL.md should be a stripped copy`);
    assert.doesNotMatch(readFileSync(skillMd, 'utf8'), /^disable-model-invocation:/m);
  }
  assert.ok(lstatSync(join(s.home, '.agents', 'skills', 'clip-edit', 'scripts')).isSymbolicLink());
  assert.ok(lstatSync(join(s.home, '.agents', 'skills', 'yak-voice', 'bans.md')).isSymbolicLink());
  assert.ok(lstatSync(join(s.home, '.agents', 'skills', 'agent-factory', 'cloud-company.md')).isSymbolicLink());
  assert.ok(!existsSync(join(s.home, '.agents', 'skills', 'worktree')));
  assert.match(readFileSync(join(s.repo, 'skills', 'clip-edit', 'SKILL.md'), 'utf8'), /^disable-model-invocation:/m);

  const r2 = s.run();
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stderr, '');
  const bashrc2 = readFileSync(bashrcPath, 'utf8');
  assert.equal(
    bashrc2.split('\n').filter((l) => l === 'export PATH="$HOME/.local/bin:$PATH"').length,
    1,
  );
});

test('.agents/environment.json declares the Antigravity install command', () => {
  const envConfig = JSON.parse(readFileSync(join(SRC, '.agents', 'environment.json'), 'utf8'));
  assert.deepEqual(envConfig, { install: 'bash setup-antigravity.sh' });
});
