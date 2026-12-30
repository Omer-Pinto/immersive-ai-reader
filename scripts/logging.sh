#!/usr/bin/env bash
# Sourced by start.sh and start-instance.sh. Everything the backend and the
# frontend print is also kept, with a time on every line, in
#   <data folder>/logs/backend-<port>.log  and  frontend-<port>.log
# so a fall of the app can be read afterwards (the terminal that started it
# may be gone by then).
LOG_DIR="${IMMERSIVE_READER_HOME:-$HOME/.immersive_reader}/logs"
mkdir -p "$LOG_DIR"

# stamp_to <file>: copy stdin to stdout and, time-stamped, to <file>.
stamp_to() {
  local file="$1" line
  while IFS= read -r line; do
    printf '%s\n' "$line"
    printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$line" >> "$file"
  done
}

# log_note <file> <text>: one time-stamped line of our own.
log_note() {
  printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$2" >> "$1"
}
