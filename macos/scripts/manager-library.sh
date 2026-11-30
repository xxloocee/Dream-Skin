#!/bin/bash
# Only the bundled core supplies these arguments; markers and theme files use separate write locks.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd -P)/common-macos.sh"
. "$SCRIPT_DIR/theme-switch-lock-macos.sh"
APPLICATION_ROOT="${1:-}"
REQUEST_PATH="${2:-}"
LOCK_SCOPE="${3:-Operation}"
[ "$#" -ge 2 ] && [ "$#" -le 3 ] && [ "${APPLICATION_ROOT:0:1}" = / ] || fail "Invalid library arguments."
case "$LOCK_SCOPE" in
  Operation) acquire_theme_switch_lock "$(new_operation_token)" ;;
  PresetMarkers) acquire_theme_switch_lock "$(new_operation_token)" preset-markers ;;
  *) fail "Invalid library lock scope." ;;
esac
trap 'release_theme_switch_lock' EXIT
export CODEX_MANAGER_LIBRARY_LOCK_HELD=1
export CODEX_MANAGER_LIBRARY_LOCK_SCOPE="$LOCK_SCOPE"
"$APPLICATION_ROOT/runtime/node/node" "$APPLICATION_ROOT/shared/core/library-worker.mjs" "$APPLICATION_ROOT" "$REQUEST_PATH"
