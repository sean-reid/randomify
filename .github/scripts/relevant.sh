#!/usr/bin/env bash
# Prints relevant=true when $PR changes a path matching the extended regex $PATTERN, or when there is no PR.
set -eu

if [ -z "${PR:-}" ]; then
  echo relevant=true
  exit 0
fi

rows=$(gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$PR/files" \
  --jq '.[] | "\(.filename)\t\(.previous_filename // "")"')
listed=$(printf '%s' "$rows" | grep -c . || true)
files=$(printf '%s\n' "$rows" | tr '\t' '\n' | grep . || true)
changed=$(gh api "repos/$GITHUB_REPOSITORY/pulls/$PR" --jq .changed_files)

# The files endpoint stops at 3000, so a longer list is treated as touching everything.
if [ "$listed" -lt "$changed" ] || printf '%s\n' "$files" | grep -Eq "$PATTERN"; then
  echo relevant=true
else
  echo relevant=false
fi
