#!/usr/bin/env bash
# Run every static check for the suite. No shell restart required.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 2

# The checks walk the directory they sit in. In a git checkout run them from a
# copy of the tracked and non-ignored files, so that ignored scratch (copies of
# the tree, build output) cannot turn them red. The copy has no .git.
if [ -e .git ]; then
    COPY="$(mktemp -d)" || exit 2
    trap 'rm -rf "$COPY"' EXIT
    git ls-files -z -co --exclude-standard |
        while IFS= read -r -d '' f; do
            # skips nested repositories and files deleted but still in the index
            if [ -f "$f" ]; then printf '%s\0' "$f"; fi
        done |
        xargs -0 -r cp -P --preserve=mode,timestamps --parents -t "$COPY" || exit 2
    "$COPY/tools/check-all.sh"
    exit
fi

FAIL=0
run() {
    echo "── $1"
    shift
    if "$@"; then :; else FAIL=1; echo; fi
}

run "syntax"            ./tools/check-syntax.sh
run "engine calls"      python3 tools/check-engine-calls.py
run "schema collisions" ./tools/check-schema-collisions.sh
run "dead keys"         ./tools/check-dead-keys.sh
run "key usage"         python3 tools/check-key-usage.py
run "prefs keys"        python3 tools/check-prefs-keys.py
run "unused imports"   python3 tools/check-unused-imports.py
run "imports"           python3 tools/check-imports.py
run "shell api"         python3 tools/check-shell-api.py
run "shell imports"     python3 tools/check-shell-imports.py
run "wiring"            python3 tools/check-wiring.py
run "schemas load"      env GSETTINGS_BACKEND=memory gjs -m tools/check-schemas.js
run "legacy api"       python3 tools/check-legacy-shell-api.py
run "migration schema" python3 tools/check-migration-map.py
run "migration map"    env GSETTINGS_BACKEND=memory gjs -m tools/migration-dry-run.js

echo
if [ "$FAIL" -ne 0 ]; then
    echo "SUITE CHECK FAILED"
    exit 1
fi
echo "ALL CHECKS PASSED"
