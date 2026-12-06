#!/usr/bin/env bash
# Nightly encrypted backup of the hua-node health store.
#
# The JSONL rows are already AES-256-GCM sealed, but device filenames leak the
# band MAC — so the tarball itself is encrypted too. Keeps the last KEEP copies.
#
# Env: BACKUP_KEY (required), DATA_DIR, BACKUP_DIR, KEEP
set -euo pipefail

DATA_DIR="${DATA_DIR:-$HOME/hua-node/data}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/hua-node/backups}"
KEEP="${KEEP:-7}"
KEY_FILE="${KEY_FILE:-$HOME/hua-node/.backup_key}"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

if [ -z "${BACKUP_KEY:-}" ]; then
  if [ -r "$KEY_FILE" ]; then
    BACKUP_KEY="$(cat "$KEY_FILE")"
  else
    log "ERROR: BACKUP_KEY not set and $KEY_FILE missing"
    exit 1
  fi
fi

if [ ! -d "$DATA_DIR" ]; then
  log "no data dir at $DATA_DIR - nothing to do"
  exit 0
fi

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%d)"
OUT="$BACKUP_DIR/huaband-$STAMP.tar.gz.enc"

rotate() {
  local count
  count=$(ls -1 "$BACKUP_DIR"/huaband-*.tar.gz.enc 2>/dev/null | wc -l)
  if [ "$count" -gt "$KEEP" ]; then
    # sort by filename: YYYYMMDD -> lexical == chronological, immune to mtime
    ls -1 "$BACKUP_DIR"/huaband-*.tar.gz.enc | sort | head -n -"$KEEP" | while read -r old; do
      rm -f "$old"
      log "pruned $(basename "$old")"
    done
  fi
}

# Skip if today's backup already exists and is non-trivial.
if [ -s "$OUT" ]; then
  log "already have $OUT - skipping"
  rotate
  exit 0
fi

TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

tar -czf - -C "$(dirname "$DATA_DIR")" "$(basename "$DATA_DIR")" > "$TMP"
BYTES=$(wc -c < "$TMP")

openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
  -pass "pass:$BACKUP_KEY" -in "$TMP" -out "$OUT"

log "wrote $OUT ($BYTES bytes plaintext, $(wc -c < "$OUT") bytes sealed)"

rotate

# Integrity self-check: can we decrypt the file we just wrote?
if openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
     -pass "pass:$BACKUP_KEY" -in "$OUT" 2>/dev/null | tar -tzf - >/dev/null 2>&1; then
  log "verify OK"
else
  log "ERROR: verify failed for $OUT"
  exit 1
fi

log "backup done"
