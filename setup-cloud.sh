#!/usr/bin/env bash
# setup-cloud.sh — bootstrap the harness in a Claude Code cloud container (claude.ai/code).
# Called by the cloud environment's setup script, which runs as root on every fresh
# container, after the session's repos are cloned and before Claude starts:
#
#   the shim in docs/MIGRATION-cloud.md, section 1
#
# What it does (idempotent, every step skipped when its input is absent):
#   1. ~/code -> the directory holding the checkouts, so every `~/code/...` path resolves.
#   2. setup.sh: skills, agents, rules and reference docs, linked as on a local machine.
#   3. <root>/CLAUDE.md, generated: cloud rules + universal standards + the domain file of
#      each domain the session's repos belong to + the skill index. Claude Code loads it
#      for any cwd under <root>.
#   4. Toolchains the attached repos need: just, Godot (games), the tools each rokit.toml pins
#      (roblox), Git LFS objects.
#   5. context-gauge, subagent-budget and cloud-stop-guard wired into each checkout's .claude/settings.json,
#      with the informational cloud bands 125k/135k (no block) in its env (scripts/cloud-hooks.mjs, #473): a
#      single-repo session reads it. Untracked: excluded; tracked: skip-worktree (#475).
#   6. Auto-compact window 200000: modelSettings.<id>.autoCompactWindow merged into
#      ~/.claude/settings.json (the file a live session was seen to read) and CLAUDE_CODE_AUTO_COMPACT_WINDOW
#      into the managed settings (scripts/cloud-compact.mjs). A session re-runs it itself.
#   7. Deny rules in ~/.claude/settings.json for connector tools no coding session uses (#508), and the
#      `merge-pr` command (scripts/merge-pr.sh) with the rule that allows it (scripts/cloud-tools.mjs).
#
# A failed step warns and moves on: a broken bootstrap must not block a session.
# Tests: SETUP_CLOUD_SKIP_TOOLCHAINS=1 skips step 4; SETUP_CLOUD_BIN_DIR (default /usr/local/bin)
# takes its installs and SETUP_CLOUD_ROKIT_TIMEOUT (default 300 s) caps the rokit pass.

set -u

REPO="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$REPO")"
WS="$REPO/workspace"
GODOT_VERSION="4.7.1" # verified: 2026-12; the games repos' CI pins the same
BIN_DIR="${SETUP_CLOUD_BIN_DIR:-/usr/local/bin}"
ROKIT_TIMEOUT="${SETUP_CLOUD_ROKIT_TIMEOUT:-300}"

warn() { echo "setup-cloud: WARNING: $*" >&2; }

# `tool owner repo version` for each pin in a rokit.toml's [tools] table (`name = "owner/repo@version"`,
# either quote); any other line in that table warns. Other tables are not tools.
rokit_pins() {
    local line table="" header pin blank
    header='^[[:space:]]*(\[+[^]]*\]+)'
    pin="^[[:space:]]*([A-Za-z0-9_-]+)[[:space:]]*=[[:space:]]*([\"'])([A-Za-z0-9][A-Za-z0-9_.-]*)/([A-Za-z0-9][A-Za-z0-9_.-]*)@([A-Za-z0-9_.+-]+)([\"'])[[:space:]]*(#.*)?$"
    blank='^[[:space:]]*(#.*)?$'
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        if [[ $line =~ $header ]]; then
            table="${BASH_REMATCH[1]//[[:space:]]/}"  # [[x]] arrays never equal [tools]
        elif [ "$table" != '[tools]' ] || [[ $line =~ $blank ]]; then
            continue
        elif [[ $line =~ $pin ]] && [ "${BASH_REMATCH[2]}" = "${BASH_REMATCH[6]}" ]; then
            echo "${BASH_REMATCH[1]} ${BASH_REMATCH[3]} ${BASH_REMATCH[4]} ${BASH_REMATCH[5]}"
        else
            warn "unreadable [tools] line in $1: $line"
        fi
    done <"$1"
}

# Install every pin of each <root>/*/rokit.toml into <bin> from its GitHub release, unless the tool
# on PATH already reports that version. Asset names differ per tool, so try the common shapes and
# keep the first that exists. Usage: rokit_install <root> <bin>
rokit_install() {
    local rokit tool owner name version tmp got tag asset exe
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    trap 'exit 143' TERM
    for rokit in "$1"/*/rokit.toml; do
        [ -f "$rokit" ] || continue
        rokit_pins "$rokit" | while read -r tool owner name version; do
            # -w: a pin of 0.33.1 is not met by 0.33.10.
            if command -v "$tool" >/dev/null 2>&1 &&
                timeout 10 "$tool" --version </dev/null 2>/dev/null | grep -qwF -- "$version"; then
                continue
            fi
            tmp="$work/$tool"
            mkdir -p "$tmp"
            got=""
            for tag in "v$version" "$version"; do
                for asset in "$tool-$version-linux-x86_64.zip" "$tool-v$version-linux-x86_64.zip" "$tool-$version-linux.zip" "$tool-linux-x86_64.zip" "$tool-linux.zip"; do
                    if curl -fsSL --connect-timeout 10 --max-time 60 -o "$tmp/tool.zip" "https://github.com/$owner/$name/releases/download/$tag/$asset" 2>/dev/null; then
                        got=1
                        break 2
                    fi
                done
            done
            if [ -n "$got" ] &&
                python3 -c "import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$tmp/tool.zip" "$tmp/x" &&
                exe="$(find "$tmp/x" -type f -name "$tool" | head -1)" && [ -n "$exe" ] &&
                install -m 755 "$exe" "$2/$tool"; then
                :
            else
                warn "$tool $version install failed (from $rokit)"
            fi
            rm -rf "$tmp"
        done
    done
}

# --- 1. ~/code ---
CODE="$HOME/code"
if [ -L "$CODE" ]; then
    [ "$(readlink "$CODE")" = "$ROOT" ] || { rm "$CODE" && ln -s "$ROOT" "$CODE"; }
elif [ -e "$CODE" ]; then
    warn "$CODE exists and is not a symlink; ~/code paths will not resolve to $ROOT"
else
    ln -s "$ROOT" "$CODE"
fi

# --- 2. skills, agents, rules, reference docs ---
# setup.sh links <root>/CLAUDE.md to the universal file; step 3 replaces that link, so
# clear a previously generated file first or setup.sh refuses to touch it.
GEN_MARK="<!-- generated by claude-config/setup-cloud.sh; edit the sources, not this file -->"
if [ -f "$ROOT/CLAUDE.md" ] && [ ! -L "$ROOT/CLAUDE.md" ] && head -1 "$ROOT/CLAUDE.md" | grep -qF "$GEN_MARK"; then
    rm "$ROOT/CLAUDE.md"
fi
bash "$REPO/setup.sh" >/dev/null || warn "setup.sh failed"

# --- 3. generated <root>/CLAUDE.md ---
# Domain by marker file: Godot project -> games; Rojo project -> roblox; Tauri or Expo -> apps;
# other package.json -> web.
domains=""
add_domain() { case " $domains " in *" $1 "*) ;; *) domains="$domains $1" ;; esac; }
for dir in "$ROOT"/*/; do
    dir="${dir%/}"
    [ "$dir" = "$REPO" ] && continue
    if [ -f "$dir/project.godot" ]; then
        add_domain games
    elif [ -f "$dir/default.project.json" ]; then
        add_domain roblox
    elif [ -d "$dir/src-tauri" ] || [ -f "$dir/app.json" ]; then
        add_domain apps
    elif [ -f "$dir/package.json" ]; then
        add_domain web
    fi
done

if [ -L "$ROOT/CLAUDE.md" ] || [ ! -e "$ROOT/CLAUDE.md" ]; then
    rm -f "$ROOT/CLAUDE.md"
    {
        echo "$GEN_MARK"
        cat "$WS/cloud/CLAUDE.md"
        echo
        cat "$WS/CLAUDE.md"
        for domain in $domains; do
            echo
            cat "$WS/$domain/CLAUDE.md"
        done
        echo
        echo "# Skill index"
        echo
        cat "$REPO/skills/INDEX.md"
    } > "$ROOT/CLAUDE.md" || warn "could not write $ROOT/CLAUDE.md"
else
    warn "$ROOT/CLAUDE.md exists and was not generated here; left alone"
fi

# --- 4. toolchains ---
if [ "${SETUP_CLOUD_SKIP_TOOLCHAINS:-}" != "1" ]; then
    if ! command -v just >/dev/null 2>&1 && ls "$ROOT"/*/[Jj]ustfile >/dev/null 2>&1; then
        pip install --quiet --root-user-action=ignore rust-just >/dev/null 2>&1 || warn "just install failed"
    fi

    if ls "$ROOT"/*/project.godot >/dev/null 2>&1 && ! command -v godot >/dev/null 2>&1; then
        tmp="$(mktemp -d)"
        bin="Godot_v${GODOT_VERSION}-stable_linux.x86_64"
        if curl -fsSL --max-time 300 -o "$tmp/godot.zip" \
            "https://github.com/godotengine/godot/releases/download/${GODOT_VERSION}-stable/${bin}.zip" &&
            python3 -c "import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$tmp/godot.zip" "$tmp" &&
            install -m 755 "$tmp/$bin" "$BIN_DIR/godot"; then
            :
        else
            warn "Godot ${GODOT_VERSION} install failed"
        fi
        rm -rf "$tmp"
    fi

    # Roblox: each tool a repo's rokit.toml pins, from its GitHub release. rokit can't do this
    # itself: it resolves releases through api.github.com, which the cloud proxy refuses; release
    # downloads are allowed. The whole pass is capped like the LFS pull below.
    if ls "$ROOT"/*/rokit.toml >/dev/null 2>&1; then
        timeout "$ROKIT_TIMEOUT" bash -c "$(declare -f warn rokit_pins rokit_install); rokit_install \"\$@\"" \
            rokit "$ROOT" "$BIN_DIR"
        [ $? -ne 124 ] || warn "rokit tool installs timed out after ${ROKIT_TIMEOUT}s"
    fi

    # A cloud clone leaves LFS files as pointer stubs; Godot imports a pointer as a broken asset.
    for attrs in "$ROOT"/*/.gitattributes; do
        [ -f "$attrs" ] || continue
        grep -q 'filter=lfs' "$attrs" || continue
        (cd "$(dirname "$attrs")" && timeout 300 git lfs pull >/dev/null 2>&1) || warn "git lfs pull failed in $(dirname "$attrs")"
    done
fi

# --- 5. context hooks ---
# The hooks go in the repo's own .claude/settings.json (a single-repo session reads it). A session
# also reads ~/.claude/settings.json (2026-12-17 evidence, step 6), but hooks there would reach every repo.
for dir in "$ROOT"/*/; do
    dir="${dir%/}"
    [ -e "$dir/.git" ] || continue
    node "$REPO/scripts/cloud-hooks.mjs" "$dir" "$REPO/hooks" >/dev/null || warn "cloud-hooks failed in $dir"
done

# --- 6. auto-compact window ---
# The Settings value never reached a session (effective_window 980k, model-default). Containers
# outlive setup, so a session re-runs cloud-compact.mjs itself (owner ruling 2026-12-17).
# SETUP_CLOUD_MANAGED_SETTINGS redirects the file (tests).
node "$REPO/scripts/cloud-compact.mjs" ${SETUP_CLOUD_MANAGED_SETTINGS:+"$SETUP_CLOUD_MANAGED_SETTINGS"} >/dev/null ||
    warn "cloud-compact failed"

# --- 7. unused connector tools, and merging ---
# Deny rules in ~/.claude/settings.json keep them out of every new session's fixed prefix (#508).
# One allow rule lets a session merge a pull request with `merge-pr` (owner ruling 2026-12-22). It is a
# copy outside the checkout, so an edit in a session's working tree doesn't change what the rule allows.
install -m 755 "$REPO/scripts/merge-pr.sh" "$BIN_DIR/merge-pr" || warn "merge-pr install failed"
node "$REPO/scripts/cloud-tools.mjs" >/dev/null || warn "cloud-tools failed"

echo "setup-cloud: done (root $ROOT; domains:${domains:- none})"
