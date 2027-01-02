#!/bin/sh
# Wait for the CI run of a commit; on failure print only the failing lines.
# Usage: sh scripts/ci-wait.sh [commit]
sha=$(git rev-parse "${1:-HEAD}") || exit 1
id=
for _ in $(seq 1 20); do
  id=$(gh run list --workflow ci.yml --commit "$sha" --json databaseId -q '.[0].databaseId')
  [ -n "$id" ] && break
  sleep 6
done
[ -n "$id" ] || { echo "No CI run for $sha"; exit 1; }
gh run watch "$id" --exit-status >/dev/null && { echo "CI passed (run $id)"; exit 0; }
echo "CI failed (run $id)"
# gh may print color codes as real escapes or as the two characters "^[".
escape=$(printf '\033')
log=$(gh run view "$id" --log-failed | cut -f3- |
  sed -E "s/($escape|\^\[)\[[0-9;]*m//g; s/^[^ ]*[0-9]Z //")
printf '%s\n' "$log" |
  grep -E 'FAIL |Error:|error TS|##\[error\]|^[-+] |❯ tests/|×' | head -30 |
  grep . || printf '%s\n' "$log" | tail -30
exit 1
