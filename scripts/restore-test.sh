#!/usr/bin/env bash
# Proves a backup can actually be restored. Restores the newest dump (or the
# file given as $1) into a SCRATCH database and compares row counts with the
# live one. Never touches the live database.
#   RESTORE_TEST_URL  required  an EMPTY scratch database (not the live one)
#   DATABASE_URL      optional  live database, for the row-count comparison
#   BACKUP_DIR        optional  default ./backups
set -euo pipefail
: "${RESTORE_TEST_URL:?Set RESTORE_TEST_URL to an empty scratch database}"
if [ -n "${DATABASE_URL:-}" ] && [ "$DATABASE_URL" = "$RESTORE_TEST_URL" ]; then
  echo "refusing: RESTORE_TEST_URL is the live database" >&2; exit 2
fi
FILE="${1:-$(ls -1t "${BACKUP_DIR:-./backups}"/avenra-*.dump 2>/dev/null | head -n1)}"
[ -n "$FILE" ] && [ -f "$FILE" ] || { echo "no backup file found" >&2; exit 2; }
echo "restoring $FILE into the scratch database ..."
pg_restore --clean --if-exists --no-owner --no-privileges --exit-on-error --dbname="$RESTORE_TEST_URL" "$FILE"

TABLES="accounts balances spot_orders trades futures_positions ledger admin_audit equity_snapshots user_meta user_prefs price_alerts"
count() { psql -XAt "$1" -c "SELECT count(*) FROM $2" 2>/dev/null || echo "n/a"; }
bad=0
printf '%-18s %10s %10s\n' table restored live
for t in $TABLES; do
  r="$(count "$RESTORE_TEST_URL" "$t")"
  if [ -n "${DATABASE_URL:-}" ]; then l="$(count "$DATABASE_URL" "$t")"; else l="-"; fi
  note=""
  # the live DB keeps changing after the dump, so live >= restored is normal
  if [ "$l" != "-" ] && [ "$r" != "n/a" ] && [ "$l" != "n/a" ] && [ "$r" -gt "$l" ]; then note="  <-- MISMATCH"; bad=1; fi
  if [ "$r" = "n/a" ]; then note="  <-- table missing"; bad=1; fi
  printf '%-18s %10s %10s%s\n' "$t" "$r" "$l" "$note"
done
if [ "$bad" = 0 ]; then echo "RESTORE TEST PASSED"; else echo "RESTORE TEST FAILED" >&2; exit 1; fi
