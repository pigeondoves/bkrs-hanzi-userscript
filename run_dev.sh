#!/usr/bin/env bash
set -euo pipefail

FILE="${1:-payload.js}"
ABS_FILE="$(realpath "$FILE")"

show_log() {
  LOG="$(ls -t logs/session_*.jsonl 2>/dev/null | head -n 1 || true)"
  echo ""
  if [ -n "$LOG" ]; then
    echo "=== LOG: $LOG ($(wc -c < "$LOG") bytes) ==="
    [ -s "$LOG" ] && tail -n 30 "$LOG"
  fi
}

trap show_log EXIT
echo "serving $ABS_FILE - Ctrl+C to stop"
PYTHONWARNINGS="ignore::DeprecationWarning" \
PYTHONUNBUFFERED=1 \
DEV_PAYLOAD_FILE="$ABS_FILE" \
./venv/bin/python -u server.py
