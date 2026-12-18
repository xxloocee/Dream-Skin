#!/bin/bash
# Persist a timezone-qualified, locale-independent identity for new processes.
process_started_at() {
  local started
  started="$(LC_ALL=C TZ=UTC /bin/ps -p "$1" -o lstart= 2>/dev/null | /usr/bin/awk '{$1=$1; print}')"
  [ -n "$started" ] || return 1
  printf 'UTC:%s\n' "$started"
}

# Only canonical UTC records can prove ordering across timezone changes.
# Round-trip the input because date also accepts partial or normalized dates.
process_start_epoch() {
  local parsed
  parsed="$(LC_ALL=C /bin/date -ju -f 'UTC:%a %b %d %T %Y' "$1" '+%s UTC:%a %b %e %T %Y' 2>/dev/null)" || return 1
  parsed="${parsed/  / }"
  [ "${parsed#* }" = "$1" ] || return 1
  printf '%s\n' "${parsed%% *}"
}

process_start_matches() {
  local pid="$1" expected="$2" actual
  [ -n "$expected" ] || return 1
  case "$expected" in
    UTC:*) actual="$(process_started_at "$pid")" || return 1 ;;
    *)
      # Legacy state has no timezone. Accept only an exact local match;
      # guessing an offset could authorize signalling a reused PID.
      actual="$(/bin/ps -p "$pid" -o lstart= 2>/dev/null | /usr/bin/awk '{$1=$1; print}')"
      ;;
  esac
  [ -n "$actual" ] && [ "$actual" = "$expected" ]
}
