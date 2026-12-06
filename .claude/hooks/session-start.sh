#!/usr/bin/env sh
# Claude Code session-start hook.
#
# It installs any missing git hooks in this clone, then lists what changed in decisions since
# the main ref. One `npm exec` serves every call, so a cold cache
# downloads once. Keep the pins in step with the MCP configs. Run it as `sh <this file>`: it needs
# no execute bit.
# More: https://github.com/nikovirtala/ark/tree/main/packages/adr#agent-setup
set -eu

cd "$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0

main_ref() {
  for f in 'docs/adr/adr.toml' 'adr.toml'; do
    [ -f "$f" ] || continue
    b="$(sed -n 's/^[[:space:]]*main_branch[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$f" | head -n 1)"
    if [ -n "$b" ] && git rev-parse --quiet --verify "$b^{commit}" >/dev/null 2>&1; then
      echo "$b"
      return
    fi
  done
  o="$(git symbolic-ref --quiet refs/remotes/origin/HEAD 2>/dev/null || true)"
  for r in "$o" refs/remotes/origin/main refs/remotes/origin/master refs/heads/main refs/heads/master; do
    if [ -n "$r" ] && git rev-parse --quiet --verify "$r^{commit}" >/dev/null 2>&1; then
      echo "$r"
      return
    fi
  done
}
SINCE="$(main_ref)"

npm exec --yes --package=@nikovirtala/adr@0.10.0 -- sh -c '
adr hooks install >/dev/null 2>&1 || true
if [ -n "$1" ]; then
  adr list --since "$1" 2>/dev/null || true
fi
' sh "$SINCE"
