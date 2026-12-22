#!/usr/bin/env bash
# setup-antigravity.sh — bootstrap the Crawford-Young harness in an Antigravity cloud VM.
# Invoked by .agents/environment.json on VM startup (and by /home/antigravity/env-setup.sh).
#
# What it does (idempotent, non-blocking on optional network steps):
#   1. Strips any non-interactive early-return guard from ~/.bashrc and ensures ~/.local/bin is on PATH.
#   2. Links ~/code to the checkout root and runs setup.sh (standards, docs, ~/.claude links).
#   3. Materializes Gemini-pillar skills into ~/.agents/skills/ with disable-model-invocation stripped
#      from the local copy only (leaving tracked files in this repo untouched).
#   4. Installs missing system CLI toolchains via apt (just, ffmpeg, git-lfs, fonts-liberation).
#
# SETUP_ANTIGRAVITY_SKIP_APT=1 skips step 4 (used in unit tests).

set -u

REPO="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$REPO")"

warn() { echo "setup-antigravity: WARNING: $*" >&2; }

# --- 1. Non-interactive ~/.bashrc & ~/.local/bin PATH ---
mkdir -p "$HOME/.local/bin"
touch "$HOME/.bashrc"
sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true
grep -qxF 'export PATH="$HOME/.local/bin:$PATH"' "$HOME/.bashrc" || echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.bashrc"

# --- 2. ~/code symlink + setup.sh ---
CODE="$HOME/code"
if [ -L "$CODE" ]; then
    [ "$(readlink "$CODE")" = "$ROOT" ] || { rm "$CODE" && ln -s "$ROOT" "$CODE"; }
elif [ -e "$CODE" ]; then
    warn "$CODE exists and is not a symlink; ~/code paths will not resolve to $ROOT"
else
    ln -s "$ROOT" "$CODE"
fi

bash "$REPO/setup.sh" >/dev/null || warn "setup.sh failed"

# --- 3. Materialize Gemini-pillar skills into ~/.agents/skills/ ---
ANTIGRAVITY_SKILLS="clip-edit yak-voice visual-asset-gates new-component agent-factory qa git-ops"
mkdir -p "$HOME/.agents/skills"

for name in $ANTIGRAVITY_SKILLS; do
    [ -f "$REPO/skills/$name/SKILL.md" ] || continue
    [ -L "$HOME/.agents/skills/$name" ] && rm "$HOME/.agents/skills/$name"
    mkdir -p "$HOME/.agents/skills/$name"
    grep -v '^disable-model-invocation:' "$REPO/skills/$name/SKILL.md" > "$HOME/.agents/skills/$name/SKILL.md"
    for item in "$REPO/skills/$name"/*; do
        [ -e "$item" ] || continue
        base="$(basename "$item")"
        [ "$base" = "SKILL.md" ] && continue
        ln -sfn "$item" "$HOME/.agents/skills/$name/$base"
    done
done

# --- 4. System CLI toolchains ---
if [ "${SETUP_ANTIGRAVITY_SKIP_APT:-}" != "1" ]; then
    pkgs=""
    command -v just >/dev/null 2>&1 || pkgs="$pkgs just"
    command -v ffmpeg >/dev/null 2>&1 || pkgs="$pkgs ffmpeg"
    command -v git-lfs >/dev/null 2>&1 || pkgs="$pkgs git-lfs"
    [ -f /usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf ] || pkgs="$pkgs fonts-liberation"

    if [ -n "$pkgs" ]; then
        if [ "$(id -u)" = "0" ] && command -v apt-get >/dev/null 2>&1; then
            (DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $pkgs >/dev/null) || warn "apt-get install ($pkgs) failed"
        elif command -v sudo >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
            (sudo -n DEBIAN_FRONTEND=noninteractive apt-get update -qq && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $pkgs >/dev/null) || warn "apt-get install ($pkgs) failed"
        fi
    fi
fi

echo "setup-antigravity: done (root $ROOT)"
