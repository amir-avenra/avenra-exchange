#!/usr/bin/env bash
# Database backup: one compressed, restorable file per run.
#   DATABASE_URL   required  the live database
#   BACKUP_DIR     optional  where files go (default ./backups)
#   BACKUP_KEEP    optional  how many files to keep (default 14)
# Run it from cron, e.g. every night:  0 3 * * *  cd /path/to/exchange && ./scripts/backup.sh
# The file is written under a temporary name, checked with pg_restore --list,
# and only then renamed, so a half-written or unreadable dump never counts.
set -euo pipefail
: "${DATABASE_URL:?Set DATABASE_URL to the database to back up}"
DIR="${BACKUP_DIR:-./backups}"
KEEP="${BACKUP_KEEP:-14}"
mkdir -p "$DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$DIR/avenra-$STAMP.dump"

pg_dump --format=custom --compress=6 --no-owner --no-privileges --file="$OUT.part" "$DATABASE_URL"
if ! pg_restore --list "$OUT.part" >/dev/null; then
  rm -f "$OUT.part"
  echo "backup FAILED: the dump could not be read back" >&2
  exit 1
fi
mv "$OUT.part" "$OUT"
chmod 600 "$OUT"
echo "backup ok: $OUT ($(du -h "$OUT" | cut -f1))"

# keep only the newest $KEEP files
ls -1t "$DIR"/avenra-*.dump 2>/dev/null | tail -n +"$((KEEP + 1))" | while read -r old; do rm -f -- "$old"; done
