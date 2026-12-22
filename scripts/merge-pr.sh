#!/bin/bash
# merge-pr <repo> <pr number> <rebase|squash|merge> <40-character head sha>
#
# Merges one pull request in a Crawford-Young repo, pinned to the head the reviewer passed.
# setup-cloud.sh installs a copy as `merge-pr`, and cloud-tools.mjs allows it without auto mode's
# check (owner ruling 2026-12-22, "let cloud sessions merge freely"). The arguments are checked here,
# after the shell has expanded them, so that rule reaches the merge endpoint and nothing else.

LC_ALL=C
if [[ $# -ne 4 || ! $1 =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*$ || ! $2 =~ ^[1-9][0-9]*$ ||
    ! $3 =~ ^(rebase|squash|merge)$ || ! $4 =~ ^[0-9a-f]{40}$ ]]; then
    echo "usage: merge-pr <repo> <pr number> <rebase|squash|merge> <40-character head sha>" >&2
    exit 2
fi
exec gh api -X PUT "repos/Crawford-Young/$1/pulls/$2/merge" -f "merge_method=$3" -f "sha=$4"
